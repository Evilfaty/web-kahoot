const GEMINI_MODELS = ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite", "gemini-3.8-flash"];
const GEMINI_TOTAL_BUDGET_MS = 8000;
const GEMINI_ATTEMPT_TIMEOUT_MS = 4000;
const GROQ_MODELS = ["openai/gpt-oss-20b", "openai/gpt-oss-120b"];
const GROQ_TIMEOUT_MS = 5000;

function buildPrompt(question, answers) {
  return (
    `Answer this multiple-choice question. Reply with ONLY the number (1, 2, 3 or 4) of the correct option.\n` +
    `Question: ${question}\n` +
    `${answers.map((a, i) => `${i + 1}. ${a}`).join("\n")}`
  );
}

async function callGemini(model, prompt, apiKey, timeoutMs) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    signal: AbortSignal.timeout(timeoutMs),
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: { temperature: 0, maxOutputTokens: 200 },
    }),
  });
  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch (e) {
    data = null;
  }
  if (!res.ok) {
    const detail = (data && data.error && data.error.message) || text.slice(0, 160) || "no details";
    const err = new Error(`Gemini HTTP ${res.status}: ${detail}`);
    err.status = res.status;
    throw err;
  }
  return (data && data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts && data.candidates[0].content.parts[0] && data.candidates[0].content.parts[0].text || "").trim();
}

async function callGroq(model, prompt, apiKey, timeoutMs) {
  const doCall = async (body) => {
    const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(timeoutMs),
      body: JSON.stringify(body),
    });
    const text = await res.text();
    let data = null;
    try {
      data = JSON.parse(text);
    } catch (e) {
      data = null;
    }
    if (!res.ok) {
      const detail = (data && data.error && data.error.message) || text.slice(0, 160) || "no details";
      const err = new Error(`Groq HTTP ${res.status}: ${detail}`);
      err.status = res.status;
      throw err;
    }
    return (data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content || "").trim();
  };
  const base = {
    model,
    messages: [{ role: "user", content: prompt }],
    temperature: 0,
    max_tokens: 512,
  };
  try {
    return await doCall({ ...base, reasoning_effort: "low" });
  } catch (e) {
    // Some models do not accept reasoning_effort. Try again without it.
    if (e.status === 400) return await doCall(base);
    throw e;
  }
}

async function solveWithGemini(prompt, apiKey, model) {
  const deadline = Date.now() + GEMINI_TOTAL_BUDGET_MS;
  const models = model ? [model] : GEMINI_MODELS;
  let lastErr = null;
  for (const m of models) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const remaining = deadline - Date.now();
      if (remaining < 500) {
        if (lastErr && lastErr.name === "TimeoutError") throw new Error("AI request timed out");
        throw lastErr || new Error("AI request timed out");
      }
      const timeoutMs = Math.min(GEMINI_ATTEMPT_TIMEOUT_MS, remaining);
      try {
        return await callGemini(m, prompt, apiKey, timeoutMs);
      } catch (e) {
        const isTimeout = e && (e.name === "TimeoutError" || e.name === "AbortError");
        lastErr = isTimeout ? new Error(`Gemini ${m} timed out`) : e;
        if ([400, 401, 403].includes(e.status)) throw lastErr;
        const retryable = e.status === 503 || e.status === 429;
        const hasTime = deadline - Date.now() > 1500;
        if (!retryable || attempt === 1 || !hasTime) break;
      }
    }
  }
  throw lastErr || new Error("Gemini failed");
}

async function solveWithGroq(prompt, apiKey, model) {
  const models = model ? [model] : GROQ_MODELS;
  let lastErr = null;
  for (const m of models) {
    try {
      return await callGroq(m, prompt, apiKey, GROQ_TIMEOUT_MS);
    } catch (e) {
      const isTimeout = e && (e.name === "TimeoutError" || e.name === "AbortError");
      lastErr = isTimeout ? new Error(`Groq ${m} timed out`) : e;
    }
  }
  throw lastErr || new Error("Groq failed");
}

// cfg: { geminiKey, geminiModel, groqKey, groqModel }
// Tries Gemini first. If Gemini fails or has no key, tries Groq.
// Returns { answer, used } or throws if every provider fails.
async function solveWithAI(question, answers, cfg) {
  const prompt = buildPrompt(question, answers);
  const errors = [];
  if (cfg && cfg.geminiKey) {
    try {
      const answer = await solveWithGemini(prompt, cfg.geminiKey, cfg.geminiModel);
      if (answer) return { answer, used: "gemini" };
      errors.push("Gemini gave an empty answer");
    } catch (e) {
      errors.push(e.message);
    }
  }
  if (cfg && cfg.groqKey) {
    try {
      const answer = await solveWithGroq(prompt, cfg.groqKey, cfg.groqModel);
      if (answer) return { answer, used: "groq" };
      errors.push("Groq gave an empty answer");
    } catch (e) {
      errors.push(e.message);
    }
  }
  if (errors.length === 0) errors.push("No AI key is set");
  throw new Error(errors.join(" | "));
}

module.exports = { solveWithAI };
