const GEMINI_MODELS = ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite", "gemini-3.8-flash"];
const TOTAL_BUDGET_MS = 10000;
const ATTEMPT_TIMEOUT_MS = 4000;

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

async function solveWithAI(question, answers, provider, apiKey, model) {
  const prompt =
    `Answer this multiple-choice question. Reply with ONLY the number (1, 2, 3 or 4) of the correct option.\n` +
    `Question: ${question}\n` +
    `${answers.map((a, i) => `${i + 1}. ${a}`).join("\n")}`;

  if (provider === "openai") {
    const res = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(8000),
      body: JSON.stringify({
        model: model || "gpt-4o-mini",
        messages: [{ role: "user", content: prompt }],
        temperature: 0,
        max_tokens: 200,
      }),
    });
    if (!res.ok) throw new Error("OpenAI HTTP " + res.status);
    const data = await res.json();
    return (data.choices?.[0]?.message?.content || "").trim();
  }

  const deadline = Date.now() + TOTAL_BUDGET_MS;
  const models = model ? [model] : GEMINI_MODELS;
  let lastErr = null;
  for (const m of models) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const remaining = deadline - Date.now();
      if (remaining < 500) {
        if (lastErr && lastErr.name === "TimeoutError") throw new Error("AI request timed out");
        throw lastErr || new Error("AI request timed out");
      }
      const timeoutMs = Math.min(ATTEMPT_TIMEOUT_MS, remaining);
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

module.exports = { solveWithAI };
