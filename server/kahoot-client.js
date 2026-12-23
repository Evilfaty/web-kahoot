const axios = require("axios");
const { CometD } = require("cometd");
const XMLHttpRequest = require("xmlhttprequest").XMLHttpRequest;

const USER_AGENT = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15";

// Node 20 has no built-in WebSocket. Use the ws package, and send the headers
// that a real Kahoot player page sends.
function getWebSocketImpl() {
  if (typeof global.WebSocket !== "undefined") return global.WebSocket;
  const Ws = require("ws");
  return class KahootWebSocket extends Ws {
    constructor(url, protocols) {
      const headers = { Origin: "https://kahoot.it", "User-Agent": USER_AGENT };
      if (protocols === undefined) super(url, { headers });
      else super(url, protocols, { headers });
    }
  };
}

// CometD expects browser globals. Node has no window or XMLHttpRequest.
function ensureBrowserGlobals() {
  if (typeof global.window !== "undefined") return;
  XMLHttpRequest.UNSENT = 0;
  XMLHttpRequest.OPENED = 1;
  XMLHttpRequest.HEADERS_RECEIVED = 2;
  XMLHttpRequest.LOADING = 3;
  XMLHttpRequest.DONE = 4;
  global.window = {
    XMLHttpRequest,
    WebSocket: getWebSocketImpl(),
    setTimeout,
    clearTimeout,
    console,
  };
}

// Challenge solve — reads the message and offset from the challenge script.
function solveChallenge(challenge) {
  const msgMatch = challenge.match(/decode\.call\(\s*this\s*,\s*'([^']+)'\s*\)/);
  if (!msgMatch) throw new Error("Challenge message not found");
  const message = msgMatch[1];

  const offsetMatch = challenge.match(/var\s+offset\s*=\s*(.*?);/);
  if (!offsetMatch) throw new Error("Challenge offset not found");
  const expression = offsetMatch[1].replace(/[^\d+\-*()]/g, "");
  if (!expression || !/^[0-9+\-*()]+$/.test(expression)) throw new Error("Unsafe challenge offset expression");
  const offset = Function(`return (${expression})`)();

  let decoded = "";
  for (let i = 0; i < message.length; i += 1) {
    decoded += String.fromCharCode((((message.charCodeAt(i) * i) + offset) % 77) + 48);
  }
  return decoded;
}

function shiftBits(rawToken, session) {
  let final = "";
  const token = Buffer.from(rawToken, "base64").toString("binary");
  for (let i = 0; i < token.length; i += 1) {
    const tokenChar = token.charCodeAt(i);
    const charCode = session.charCodeAt(i % session.length);
    final += String.fromCharCode(tokenChar ^ charCode);
  }
  return final;
}

async function acquireSession(pin) {
  const res = await axios.get(`https://kahoot.it/reserve/session/${pin}/`, {
    headers: { "User-Agent": USER_AGENT },
    validateStatus: () => true,
  });
  if (res.status === 404 || res.data === "Not found") throw new Error("Game not found");
  const token = res.headers["x-kahoot-session-token"];
  if (!token) throw new Error("No session token in response headers");
  const solved = solveChallenge(res.data.challenge);
  return { pin, sessionId: shiftBits(token, solved) };
}

function parseContent(data) {
  const content = data && data.content;
  if (typeof content === "string") {
    try {
      return JSON.parse(content);
    } catch (e) {
      return null;
    }
  }
  return content && typeof content === "object" ? content : null;
}

function choiceText(choice) {
  if (typeof choice === "string") return choice;
  if (!choice || typeof choice !== "object") return "";
  return choice.answer || choice.text || choice.label || "";
}

// Channel names, login packet and event ids follow current public Kahoot player
// implementations (kahootbot, Kahoot.lol, kAIhoot). They are not yet checked
// against our own live capture.
// TODO: confirm channel names, login packet and question fields from a live Kahoot capture.
function connectKahoot(pin, sessionId, name, onQuestion, onJoined, onError, onStatus) {
  ensureBrowserGlobals();
  const client = new CometD();
  client.configure({
    url: `wss://kahoot.it/cometd/${pin}/${sessionId}`,
    requestHeaders: { "User-Agent": USER_AGENT },
  });
  // Kahoot needs a WebSocket. Do not fall back to long-polling on the wss URL.
  client.unregisterTransport("long-polling");
  client.unregisterTransport("callback-polling");

  const nickname = (name && String(name).trim().slice(0, 24)) || ("player" + Math.random().toString(36).slice(2, 7));

  client.addListener("/service/player", (message) => {
    const data = message && message.data;
    if (!data) return;
    const content = parseContent(data);
    if (content && Array.isArray(content.choices)) {
      const question = content.question || content.title;
      if (question) {
        onQuestion({
          question: String(question),
          answers: content.choices.map(choiceText),
          questionIndex: content.questionIndex ?? content.gameBlockIndex,
          timeAvailable: typeof content.timeAvailable === "number" ? content.timeAvailable : null,
        });
        return;
      }
    }
    if (data.id === 1 && onStatus) onStatus("Get ready for the next question...");
    if (data.id === 4 && onStatus) onStatus("Time is up! Waiting for the next question...");
    if (data.id === 3 && onStatus) onStatus("Game over.");
    if (data.id === 2 && onStatus) {
      onStatus("The host started a question, but Kahoot sent no question text. In the host game settings, turn on \"Show questions & answers on players' devices\", then start a new game.");
    }
  });

  client.addListener("/service/controller", (message) => {
    const data = message && message.data;
    if (!data) return;
    if (data.type !== "loginResponse") return;
    if (data.error) {
      if (onError) onError(data.description || data.error);
      return;
    }
    if (onJoined) onJoined(data);
    client.publish("/service/controller", {
      id: 16,
      type: "message",
      host: "kahoot.it",
      gameid: pin,
      content: JSON.stringify({ usingNamerator: false }),
    });
  });

  client.handshake((reply) => {
    if (!reply.successful) {
      const f = reply.failure || {};
      console.log("kahoot handshake failed", f.reason || f.message || f.error || f.exception?.message || "unknown");
      if (onError) onError("Kahoot handshake failed");
      return;
    }
    client.subscribe("/service/player", () => {});
    client.subscribe("/service/controller", () => {});
    client.subscribe(`/audience-questions/approved/${pin}`, () => {});
    client.publish("/service/controller", {
      type: "login",
      gameid: pin,
      host: "kahoot.it",
      name: nickname,
      content: "{}",
    });
  });

  // UNVERIFIED: answer packet shape. It follows current public Kahoot player implementations.
  // TODO: confirm the answer submit packet from a live Kahoot capture.
  client.answer = (choice, questionIndex, callback) => {
    client.publish("/service/controller", {
      gameid: pin,
      type: "message",
      host: "kahoot.it",
      id: 45,
      content: JSON.stringify({ type: "quiz", choice, questionIndex }),
    }, null, (reply) => {
      if (callback) callback(!!(reply && reply.successful !== false));
    });
  };

  client.addListener("/meta/disconnect", () => console.log("kahoot ws disconnected"));
  return client;
}

module.exports = { acquireSession, connectKahoot };
