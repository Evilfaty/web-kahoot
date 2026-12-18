const express = require("express");
const path = require("path");
const { acquireSession, connectKahoot } = require("./kahoot-client");
const { solveWithAI } = require("./ai");

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, "..", "public")));

const sessions = new Map();

// Server-side API key. Set these in the host settings (Render > Environment).
// GEMINI_API_KEY is the default key. OPENAI_API_KEY is optional.
function getServerConfig(provider) {
  const geminiKey = (process.env.GEMINI_API_KEY || "").trim();
  const openaiKey = (process.env.OPENAI_API_KEY || "").trim();
  if (provider === "openai") return { provider: "openai", apiKey: openaiKey };
  return { provider: "gemini", apiKey: geminiKey };
}

app.get("/config", (req, res) => {
  const geminiKey = (process.env.GEMINI_API_KEY || "").trim();
  const openaiKey = (process.env.OPENAI_API_KEY || "").trim();
  const provider = (process.env.AI_PROVIDER || (geminiKey ? "gemini" : openaiKey ? "openai" : "gemini")).trim();
  res.set("Cache-Control", "no-store");
  res.json({
    serverKey: Boolean(geminiKey || openaiKey),
    provider,
    model: (process.env.AI_MODEL || "").trim(),
  });
});

app.post("/join", async (req, res) => {
  const { pin, name, provider: reqProvider, apiKey: reqKey, model: reqModel } = req.body;
  try { 
    // Use the server key when one is set. A key typed in the page is only a fallback.
    const serverCfg = getServerConfig(reqProvider);
    const provider = serverCfg.apiKey ? serverCfg.provider : reqProvider;
    const apiKey = (reqKey && reqKey.trim()) || serverCfg.apiKey;
    const model = (reqModel && reqModel.trim()) || (serverCfg.apiKey ? process.env.AI_MODEL || "" : "");
    if (!apiKey) throw new Error("API key is not set. Add GEMINI_API_KEY in the host settings.");
    const { sessionId } = await acquireSession(pin);
    const sid = Math.random().toString(36).slice(2);
    const sseClients = new Set();
    const session = {
      client: null,
      pin,
      sseClients,
      events: [],
      eventSeq: 0,
      lastStatus: "Joining game...",
      lastQuestion: null,
      questionIndex: 0,
      questionSeq: 0,
    };
    const send = (obj) => {
      const evt = { ...obj, _id: ++session.eventSeq };
      if (evt.status) session.lastStatus = evt.status;
      if (evt.question) session.lastQuestion = evt;
      session.events.push(evt);
      if (session.events.length > 200) session.events.shift();
      const payload = JSON.stringify(evt);
      for (const c of sseClients) c.write(`data: ${payload}\n\n`);
    };

    const client = connectKahoot(pin, sessionId, name, async (questionData) => {
      // TODO: confirm the question fields and answer choice fields from a live Kahoot capture.
      const q = questionData.question || "";
      const answers = questionData.answers || questionData.choices || [];
      const questionIndex = Number.isInteger(questionData.questionIndex) ? questionData.questionIndex : 0;
      const questionSeq = ++session.questionSeq;
      session.questionIndex = questionIndex;
      const timeAvailable = questionData.timeAvailable || null;
      // Show the question now. Do not wait for the AI response.
      send({ question: q, answers, questionIndex, timeAvailable });
      let suggestion = "";
      const aiStart = Date.now();
      try {
        suggestion = await solveWithAI(q, answers, provider, apiKey, model);
        console.log(`[${pin}] AI ok in ${Date.now() - aiStart} ms: ${suggestion}`);
      } catch (e) {
        suggestion = "AI error: " + e.message;
        console.log(`[${pin}] AI failed in ${Date.now() - aiStart} ms: ${e.message}`);
      }
      if (session.questionSeq !== questionSeq) return;
      send({ questionIndex, suggestion });
    }, () => {
      console.log(`[${pin}] joined as ${name || "player"}`);
      send({ status: "Joined the game. Waiting for the host to start a question." });
    }, (err) => {
      console.log(`[${pin}] kahoot error: ${err}`);
      send({ status: "Kahoot error: " + err });
    }, (info) => {
      send({ status: info });
    });

    session.client = client;
    sessions.set(sid, session);
    res.json({ sid });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.get("/events/:sid", (req, res) => {
  const s = sessions.get(req.params.sid);
  if (!s) return res.status(404).end();
  res.set({
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  if (res.flushHeaders) res.flushHeaders();
  s.sseClients.add(res);
  // Send padding to make proxies such as Cloudflare start streaming at once.
  res.write(":" + " ".repeat(4096) + "\n\n");
  res.write(`data: ${JSON.stringify({ status: s.lastStatus })}\n\n`);
  if (s.lastQuestion) res.write(`data: ${JSON.stringify(s.lastQuestion)}\n\n`);
  const heartbeat = setInterval(() => res.write(": keep-alive\n\n"), 15000);
  req.on("close", () => {
    clearInterval(heartbeat);
    s.sseClients.delete(res);
  });
});

// Phone browsers poll this endpoint. A normal short response works through
// Cloudflare Tunnel, which buffers long event streams.
app.get("/poll/:sid", (req, res) => {
  const s = sessions.get(req.params.sid);
  if (!s) return res.status(404).json({ error: "session gone" });
  const after = Number(req.query.after) || 0;
  res.set({ "Cache-Control": "no-store", "CDN-Cache-Control": "no-store" });
  res.json({ events: s.events.filter((e) => e._id > after) });
});

app.post("/answer/:sid", (req, res) => {
  const s = sessions.get(req.params.sid);
  if (!s) return res.status(404).end();
  const choice = Number(req.body && req.body.choice);
  if (!Number.isInteger(choice) || choice < 0) return res.status(400).json({ ok: false, error: "bad choice" });
  if (!s.client || typeof s.client.answer !== "function") return res.status(400).json({ ok: false, error: "not joined" });
  // UNVERIFIED: answer packet shape from public Kahoot player implementations.
  // TODO: confirm the answer submit packet from a live Kahoot capture.
  let done = false;
  const finish = (ok) => {
    if (done) return;
    done = true;
    res.json({ ok });
  };
  s.client.answer(choice, s.questionIndex ?? 0, finish);
  setTimeout(() => finish(false), 5000);
});

const PORT = Number(process.env.PORT) || 3000;
app.listen(PORT, "0.0.0.0", () => console.log(`Listening on port ${PORT}`));
