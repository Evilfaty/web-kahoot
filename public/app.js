let sid = null;
let pollTimer = null;
let stopped = false;
let lastEventId = 0;
let chosenIndex = -1;
let timerInterval = null;
let timerEnd = 0;
let currentAnswers = [];
let currentQuestionIndex = -1;
let aiHidden = false;
let statusBeforeHide = "";
const SHAPES = ["triangle", "diamond", "circle", "square"];

function normalize(text) {
  return String(text || "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

function findSuggestedIndex(answers, suggestion) {
  const raw = String(suggestion || "").trim();
  if (!raw || raw.toLowerCase().startsWith("ai error")) return -1;
  const num = raw.match(/^\s*([1-9])\s*[\).:]?\s*$/);
  if (num) {
    const idx = Number(num[1]) - 1;
    if (idx >= 0 && idx < answers.length) return idx;
  }
  const target = normalize(raw);
  if (!target) return -1;
  let exact = -1;
  answers.forEach((a, i) => {
    if (normalize(a) === target) exact = i;
  });
  if (exact >= 0) return exact;
  let best = -1;
  let bestLen = 0;
  answers.forEach((a, i) => {
    const n = normalize(a);
    if (n && target.includes(n) && n.length > bestLen) {
      best = i;
      bestLen = n.length;
    }
  });
  return best;
}

function stopTimer() {
  if (timerInterval) clearInterval(timerInterval);
  timerInterval = null;
}

function startTimer(ms) {
  stopTimer();
  const timerEl = document.getElementById("timer");
  if (!ms || typeof ms !== "number" || ms <= 0) {
    timerEl.textContent = "--";
    return;
  }
  timerEnd = Date.now() + ms;
  const update = () => {
    const left = Math.max(0, Math.ceil((timerEnd - Date.now()) / 1000));
    timerEl.textContent = String(left);
    if (left <= 0) {
      stopTimer();
      if (currentAnswers.length) showWaiting("Time is up! Waiting for the next question...");
    }
  };
  update();
  timerInterval = setInterval(update, 200);
}

function setGameStatus(text) {
  document.getElementById("status").textContent = text || "";
}

function showWaiting(text) {
  stopTimer();
  document.getElementById("timer").textContent = "--";
  document.getElementById("question").textContent = text;
  document.getElementById("answers").innerHTML = "";
  document.getElementById("status").textContent = "";
  currentAnswers = [];
  currentQuestionIndex = -1;
  chosenIndex = -1;
}

async function submitAnswer(index) {
  if (chosenIndex !== -1 || !sid) return;
  chosenIndex = index;
  const tiles = document.querySelectorAll(".answer-tile");
  tiles.forEach((tile, i) => {
    tile.disabled = true;
    tile.classList.toggle("chosen", i === index);
    tile.classList.toggle("dimmed", i !== index);
  });
  setGameStatus("Sending answer...");
  try {
    const res = await fetch(`/answer/${sid}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ choice: index }),
    });
    const data = await res.json();
    if (res.ok && data.ok) {
      setGameStatus("Answer sent.");
    } else {
      setGameStatus("Answer not accepted. Pick again if the question is open.");
      chosenIndex = -1;
      tiles.forEach((tile, i) => {
        tile.disabled = false;
        tile.classList.remove("chosen", "dimmed");
        tile.classList.toggle("suggested", tile.dataset.suggested === "1");
      });
    }
  } catch (e) {
    setGameStatus("Answer failed: " + e.message);
    chosenIndex = -1;
    tiles.forEach((tile) => { tile.disabled = false; });
  }
}

function applySuggestion(suggestion) {
  window.__lastSuggestion = String(suggestion || "");
  const wrap = document.getElementById("answers");
  const tiles = wrap.querySelectorAll(".answer-tile");
  const pick = findSuggestedIndex(currentAnswers, suggestion);
  tiles.forEach((tile, i) => {
    tile.classList.toggle("suggested", i === pick);
    tile.dataset.suggested = i === pick ? "1" : "0";
    const oldDot = tile.querySelector(".pick-dot");
    const oldLabel = tile.querySelector(".pick-label");
    if (oldDot) oldDot.remove();
    if (oldLabel) oldLabel.remove();
    if (i === pick) {
      const dot = document.createElement("span");
      dot.className = "pick-dot";
      dot.title = "AI suggested answer";
      tile.appendChild(dot);
      const label = document.createElement("span");
      label.className = "pick-label";
      label.textContent = "AI pick";
      tile.appendChild(label);
    }
  });
  const isError = String(suggestion || "").toLowerCase().startsWith("ai error");
  if (aiHidden) {
    setGameStatus("");
  } else if (isError) {
    setGameStatus(suggestion);
  } else if (suggestion) {
    setGameStatus("AI pick is ready. Click the tile you want to send.");
  }
}

function renderQuestion(question, answers, suggestion, questionIndex, timeAvailable) {
  const questionEl = document.getElementById("question");
  const wrap = document.getElementById("answers");
  questionEl.textContent = question || "Waiting for the host...";
  wrap.innerHTML = "";
  chosenIndex = -1;
  const list = Array.isArray(answers) ? answers : [];
  currentAnswers = list;
  currentQuestionIndex = Number.isInteger(questionIndex) ? questionIndex : -1;

  list.forEach((answer, i) => {
    const tile = document.createElement("button");
    tile.type = "button";
    tile.className = "answer-tile c" + (i % 4);
    tile.dataset.suggested = "0";

    const shape = document.createElement("span");
    shape.className = "shape " + SHAPES[i % 4];
    tile.appendChild(shape);

    const text = document.createElement("span");
    text.className = "answer-text";
    text.textContent = answer;
    tile.appendChild(text);

    tile.addEventListener("click", () => submitAnswer(i));
    wrap.appendChild(tile);
  });

  startTimer(timeAvailable);
  setGameStatus(suggestion || aiHidden ? "" : "AI is thinking...");
  applySuggestion(suggestion || "");
}

document.getElementById("join").onclick = async () => {
  const joinStatus = document.getElementById("joinStatus");
  const pin = document.getElementById("pin").value.trim();
  const name = document.getElementById("name").value.trim();
  joinStatus.textContent = "Joining game...";
  const res = await fetch("/join", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ pin, name }),
  });
  const data = await res.json();
  if (!res.ok) {
    joinStatus.textContent = "";
    return alert(data.error || "join failed");
  }
  sid = data.sid;
  document.getElementById("pinLabel").textContent = pin;
  document.getElementById("playerLabel").textContent = name || "player";
  document.getElementById("joinScreen").classList.add("hidden");
  document.getElementById("gameScreen").classList.remove("hidden");
  setGameStatus("Connected. Joining game...");
  startTimer(null);

  const handleMessage = (msg) => {
    if (msg._id) lastEventId = msg._id;
    if (msg.status) {
      if (/^(Get ready|Time is up|Game over)/i.test(msg.status)) {
        showWaiting(msg.status);
      } else {
        setGameStatus(msg.status);
      }
      return;
    }
    if (msg.question || Array.isArray(msg.answers)) {
      renderQuestion(msg.question, msg.answers, msg.suggestion, msg.questionIndex, msg.timeAvailable);
      return;
    }
    if (typeof msg.suggestion === "string" && (msg.questionIndex === undefined || msg.questionIndex === currentQuestionIndex)) {
      applySuggestion(msg.suggestion);
    }
  };

  const poll = async () => {
    if (stopped) return;
    try {
      const r = await fetch(`/poll/${sid}?after=${lastEventId}`, { cache: "no-store" });
      if (!r.ok) throw new Error("poll failed");
      const data = await r.json();
      (data.events || []).forEach(handleMessage);
      if (document.getElementById("status").textContent === "Connection to server lost. Retrying...") {
        setGameStatus("");
      }
    } catch (e) {
      setGameStatus("Connection to server lost. Retrying...");
    }
    if (!stopped) pollTimer = setTimeout(poll, 700);
  };
  poll();
};

function setAiHidden(hidden) {
  aiHidden = !!hidden;
  document.body.classList.toggle("ai-hidden", aiHidden);
  const btn = document.getElementById("hideAi");
  btn.classList.toggle("on", aiHidden);
  btn.title = aiHidden ? "Show AI help" : "Hide AI help";
  btn.setAttribute("aria-label", btn.title);
  if (aiHidden) {
    statusBeforeHide = document.getElementById("status").textContent;
    setGameStatus("");
    return;
  }
  // Show the AI help again: rebuild the tile mark and the AI text.
  const last = window.__lastSuggestion || "";
  applySuggestion(last);
  if (chosenIndex !== -1) {
    setGameStatus(statusBeforeHide || "Answer sent.");
  } else if (!last && currentAnswers.length) {
    setGameStatus("AI is thinking...");
  }
}

document.getElementById("hideAi").onclick = () => {
  setAiHidden(!aiHidden);
};

document.getElementById("leave").onclick = () => {
  stopped = true;
  clearTimeout(pollTimer);
  stopTimer();
  window.location.reload();
};
