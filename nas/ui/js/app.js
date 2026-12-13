// SynoloGPT page logic.
import { BrowserDsm, synoToken, forgetToken } from "./dsm.js";
import { TOOLS, runTool } from "./tools.js";
import { md, esc } from "./md.js";

const $ = (id) => document.getElementById(id);

// In DSM the page belongs inside a DSM window: opened on its own, send the
// browser to the DSM desktop and have DSM open the app there.
const FRAMED = window.top !== window;
const LOCAL = /^(127\.0\.0\.1|localhost)$/.test(location.hostname);
if (!FRAMED && !LOCAL) location.replace("/?launchApp=SYNO.SDS.SynoloGPT.Instance");
if (FRAMED) document.documentElement.classList.add("in-dsm");
const dsm = new BrowserDsm();
const LABEL = { system_overview: "System overview", storage_health: "Storage health", drive_smart: "Drive SMART", packages: "Packages",
  file_services: "File services", shared_folders: "Shared folders", folder_permissions: "Folder permissions", users_and_groups: "Users and groups",
  security_status: "Security status", logs: "Logs", sign_in_activity: "Sign-in activity", current_connections: "Current connections",
  certificates: "Certificates", scheduled_tasks: "Scheduled tasks", network: "Network", remote_access: "Remote access", containers: "Containers" };
const SUGGEST = ["How healthy are my drives?", "What does Security Advisor still flag?", "Are my certificates valid and renewing?",
  "Who signed in recently?", "Which shared folders use the most space?", "What's reachable from the internet?"];

let status = null, conversation = null, busy = false, stopping = false;

// ---------- service calls (through api.cgi, which checks the DSM sign-in)
async function api(path, { method = "GET", body, query = {} } = {}) {
  const qs = new URLSearchParams({ p: path, ...query });
  const token = await synoToken();
  const r = await fetch(`api.cgi?${qs}`, {
    method, credentials: "same-origin", cache: "no-store",
    headers: { ...(token ? { "X-SYNO-TOKEN": token } : {}), ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  let j = null; try { j = await r.json(); } catch { /* not JSON */ }
  if (r.status === 401 && j?.code === "dsm_auth") forgetToken();
  if (!r.ok) { const e = new Error(j?.error || `Request failed (HTTP ${r.status})`); e.status = r.status; e.code = j?.code; e.diag = j?.diag; throw e; }
  return j;
}

// ---------- navigation
function show(page) {
  for (const b of document.querySelectorAll(".nav button")) {
    if (b.dataset.page === page) b.setAttribute("aria-current", "page"); else b.removeAttribute("aria-current");
  }
  for (const s of document.querySelectorAll(".page")) s.hidden = s.id !== `page-${page}`;
  if (page === "chat") $("input").focus();
  if (page === "notes") loadNotes();
}
document.querySelector(".nav").addEventListener("click", (e) => { const b = e.target.closest("button[data-page]"); if (b) show(b.dataset.page); });

// ---------- status
function setDot(id, cls, text) { $(`dot${id}`).className = `dot ${cls}`; $(`txt${id}`).textContent = text; }

async function refresh() {
  try { status = await api("/api/status"); }
  catch (e) {
    status = null;
    setDot("Dsm", "err", e.code === "dsm_auth" ? "DSM: not signed in" : "Service unavailable");
    setDot("Gpt", "", "ChatGPT: unknown");
    banner(e.code === "dsm_auth" ? "warn" : "warn", e.code === "dsm_auth" ? "Your DSM session has ended." : "SynoloGPT isn't responding.",
      e.code === "dsm_auth" ? "Sign in to DSM again, then reopen SynoloGPT." : esc(e.message));
    renderConnection(); lock(true); return;
  }
  const g = status.chatgpt;
  setDot("Dsm", "ok", `DSM: ${status.user}`);
  if (!status.isOwner) setDot("Gpt", "warn", "ChatGPT: someone else's");
  else setDot("Gpt", g.signedIn ? (g.planUsage ? "ok" : "warn") : "err", g.signedIn ? "ChatGPT: connected" : "ChatGPT: not connected");
  $("dsmUser").textContent = status.user;
  if (status.nas) { for (const el of document.querySelectorAll(".nas-name")) el.textContent = status.nas; $("input").placeholder = `Ask about ${status.nas}…`; }
  $("version").textContent = status.version;
  if (!status.isOwner) banner("warn", "This assistant belongs to another DSM user.", `It's connected to <b>${esc(status.owner)}</b>'s ChatGPT account, so only ${esc(status.owner)} can use it.`);
  else if (!g.signedIn) banner("info", "Connect your ChatGPT account to start.", `SynoloGPT answers with your ChatGPT plan. <button class="btn primary" type="button" data-go="connection" style="margin-left:8px">Connect ChatGPT</button>`);
  else if (!g.planUsage) banner("warn", "ChatGPT didn't allow plan usage.", "Disconnect and connect again, and allow SynoloGPT to use your plan.");
  else banner(null);
  renderConnection();
  lock(!(status.isOwner && g.signedIn && g.planUsage));
}
function banner(kind, title, html) {
  $("chatBanner").innerHTML = kind ? `<div class="banner ${kind === "info" ? "info" : ""}"><div><b>${esc(title)}</b><div>${html}</div></div></div>` : "";
}
$("chatBanner").addEventListener("click", (e) => { const b = e.target.closest("[data-go]"); if (b) show(b.dataset.go); });
// While an answer is coming, the Send button becomes Stop.
function lock(locked) {
  $("input").disabled = locked || busy; $("model").disabled = locked || busy;
  const send = $("send");
  send.textContent = busy ? "Stop" : "Send";
  send.classList.toggle("stop", busy);
  send.disabled = busy ? stopping : locked;
}
async function stop() {
  if (!busy || stopping || !conversation) return;
  stopping = true; lock(true);
  try { await api("/api/stop", { method: "POST", body: { conversation } }); } catch { /* the turn may have just ended */ }
}

// ---------- connection page
function renderConnection(errorText = "") {
  const card = $("gptCard");
  if (!status) { card.innerHTML = `<p class="help">Status unavailable.</p>`; return; }
  const g = status.chatgpt;
  if (!status.isOwner) {
    card.innerHTML = `<dl class="kv"><dt>Status</dt><dd><span class="tag warn">In use by ${esc(status.owner)}</span></dd></dl>
      <p class="help" style="margin:12px 0 0">Only ${esc(status.owner)} can use or disconnect this ChatGPT account.</p>`;
    return;
  }
  if (g.signedIn) {
    card.innerHTML = `<dl class="kv">
        <dt>Status</dt><dd>${g.planUsage ? '<span class="tag ok">Connected</span>' : '<span class="tag warn">Connected without plan usage</span>'}</dd>
        <dt>Account</dt><dd>${esc(g.email ?? "")}</dd>
        <dt>Owner in DSM</dt><dd>${esc(status.owner ?? status.user)}</dd>
      </dl>
      <div class="row" style="margin-top:16px"><button class="btn danger" type="button" id="disconnect">Disconnect</button>
      <span class="help">Signs out and revokes SynoloGPT's access to your ChatGPT plan.</span></div>`;
    $("disconnect").onclick = async () => {
      $("disconnect").disabled = true;
      try { await api("/api/signout", { method: "POST", body: {} }); } catch (e) { renderConnection(e.message); return; }
      await refresh();
    };
    return;
  }
  card.innerHTML = `<dl class="kv"><dt>Status</dt><dd><span class="tag">Not connected</span></dd></dl>
    <ol class="steps">
      <li><b>Open the ChatGPT sign-in.</b> Sign in and allow SynoloGPT to use your plan.<br>
        <button class="btn primary" type="button" id="startSignin" style="margin-top:8px">Sign in with ChatGPT</button></li>
      <li><b>Copy the address you land on.</b> After you approve, the new tab tries to open an address starting with
        <code>http://127.0.0.1:1455/auth/callback</code> and shows a "can't connect" error. That's expected: the sign-in code is in that address.
        Copy the whole address from that tab's address bar, then close the tab.</li>
      <li><b>Paste it here.</b>
        <textarea class="field" id="cbAddress" rows="3" placeholder="http://127.0.0.1:1455/auth/callback?code=…" style="margin-top:8px" spellcheck="false" autocomplete="off"></textarea>
        <div class="row" style="margin-top:8px"><button class="btn primary" type="button" id="finishSignin">Finish</button></div></li>
    </ol>
    <div class="msg-err" id="signinErr">${esc(errorText)}</div>`;
  $("startSignin").onclick = async () => {
    const w = window.open("about:blank", "_blank");
    try { const { url } = await api("/api/signin/start", { method: "POST", body: {} });
      if (w) { w.opener = null; w.location.href = url; } else window.open(url, "_blank", "noopener"); }
    catch (e) { if (w) w.close(); $("signinErr").textContent = e.message; }
  };
  $("finishSignin").onclick = async () => {
    const address = $("cbAddress").value.trim();
    if (!address) { $("signinErr").textContent = "Paste the address first."; return; }
    $("finishSignin").disabled = true; $("signinErr").textContent = "";
    try { await api("/api/signin/finish", { method: "POST", body: { address } }); }
    catch (e) { $("finishSignin").disabled = false; $("signinErr").textContent = e.message; return; }
    await refresh(); await loadModels(); show("chat");
  };
}
$("toolList").innerHTML = TOOLS.map((t) => `<li title="${esc(t.description)}">${esc(LABEL[t.name] ?? t.name)}</li>`).join("");

// ---------- notes
async function loadNotes() {
  $("notesMsg").textContent = "";
  try { const { notes, max } = await api("/api/notes"); $("notes").value = notes; $("notes").maxLength = max; }
  catch (e) { $("notesMsg").textContent = e.message; }
}
$("saveNotes").onclick = async () => {
  $("saveNotes").disabled = true;
  try { await api("/api/notes", { method: "POST", body: { notes: $("notes").value } }); $("notesMsg").textContent = "Saved. New questions will use these notes."; }
  catch (e) { $("notesMsg").textContent = e.message; }
  finally { $("saveNotes").disabled = false; }
};

// ---------- models
async function loadModels() {
  try {
    const { models } = await api("/api/models");
    const saved = localStorage.getItem("synologpt-model");
    $("model").innerHTML = models.map((m) => `<option value="${esc(m.id)}">${esc(m.name)}</option>`).join("");
    if (saved && models.some((m) => m.id === saved)) $("model").value = saved;
  } catch { /* shown via status */ }
}
$("model").onchange = () => localStorage.setItem("synologpt-model", $("model").value);

// ---------- chat
const input = $("input");
const grow = () => { input.style.height = "auto"; input.style.height = Math.min(input.scrollHeight, 180) + "px"; };
input.addEventListener("input", grow);
input.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); ask(); } });
$("form").onsubmit = (e) => { e.preventDefault(); if (busy) stop(); else ask(); };
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && busy) stop(); });
$("suggest").innerHTML = SUGGEST.map((s) => `<button type="button">${esc(s)}</button>`).join("");
$("suggest").onclick = (e) => { const b = e.target.closest("button"); if (b && !input.disabled) { input.value = b.textContent; ask(); } };
$("newChat").onclick = async () => {
  if (busy) return;
  if (conversation) api("/api/reset", { method: "POST", body: { conversation } }).catch(() => {});
  conversation = null; $("thread").innerHTML = ""; $("welcome").hidden = false; input.focus();
};

const scroller = $("chatScroll");
const nearBottom = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 160;
const toBottom = () => { scroller.scrollTop = scroller.scrollHeight; };

function addTurn(role, text) {
  $("welcome").hidden = true;
  const t = document.createElement("div");
  t.className = `turn ${role}`;
  if (role === "user") { t.innerHTML = `<div class="bubble"></div>`; t.firstChild.textContent = text; }
  else t.innerHTML = `<img class="avatar" src="images/icon_64.png" alt=""><div class="body"><div class="who">SynoloGPT</div><div class="chips"></div>
    <div class="answer"><span class="thinking" aria-label="Working"><i></i><i></i><i></i></span></div></div>`;
  $("thread").appendChild(t); toBottom();
  return t;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function runTools(calls, chips) {
  return Promise.all(calls.map(async (c) => {
    const chip = document.createElement("span");
    chip.className = "chip running";
    let arg = ""; try { arg = Object.values(JSON.parse(c.arguments || "{}")).filter((v) => v !== null && v !== "").join(", "); } catch { /* none */ }
    chip.textContent = (LABEL[c.name] ?? c.name) + (arg ? `: ${arg}` : "");
    chips.appendChild(chip);
    const started = performance.now();
    let output;
    try { output = await runTool(dsm, c.name, c.arguments); }
    catch (e) { output = JSON.stringify({ error: String(e.message || e) }); }
    chip.classList.remove("running");
    if (output.startsWith('{"error"')) chip.classList.add("failed");
    chip.title = `${((performance.now() - started) / 1000).toFixed(1)} s`;
    return { call_id: c.call_id, output };
  }));
}

async function ask() {
  const text = input.value.trim();
  if (!text || busy || input.disabled) return;
  busy = true; stopping = false; lock(true); input.value = ""; grow();
  addTurn("user", text);
  const turn = addTurn("assistant"), answerEl = turn.querySelector(".answer"), chips = turn.querySelector(".chips");
  let answer = "", failed = false, stopped = false;
  const fail = (msg) => { failed = true; answerEl.innerHTML = (answer ? md(answer) : "") + `<p class="error">${esc(msg)}</p>`; };
  try {
    const start = await api("/api/turn", { method: "POST", body: { conversation, model: $("model").value, text } });
    conversation = start.conversation;
    let after = start.from, ended = false, idle = 0;
    while (!ended) {
      const { events, next } = await api("/api/events", { query: { conversation, after: String(after) } });
      after = next;
      for (const e of events) {
        const stick = nearBottom();
        if (e.type === "text") { answer += e.delta; answerEl.innerHTML = md(answer); }
        else if (e.type === "tools_needed") {
          if (!answer) answerEl.innerHTML = `<span class="thinking" aria-label="Working"><i></i><i></i><i></i></span>`;
          const results = await runTools(e.calls, chips);
          try { await api("/api/tool-results", { method: "POST", body: { conversation, results } }); }
          catch (err) { if (!stopping) throw err; }
        }
        else if (e.type === "notice") { const n = document.createElement("div"); n.className = "note"; n.textContent = e.text; turn.querySelector(".body").appendChild(n); }
        else if (e.type === "error") fail(e.text);
        else if (e.type === "stopped") {
          stopped = true;
          const n = document.createElement("div"); n.className = "note"; n.textContent = "Stopped. The question wasn't kept in the conversation; it's back in the box to send again.";
          turn.querySelector(".body").appendChild(n);
          turn.querySelector(".thinking")?.remove();
          if (!input.value) { input.value = text; grow(); }
        }
        else if (e.type === "end") ended = true;
        if (stick) toBottom();
      }
      if (!ended) { idle = events.length ? 0 : idle + 1; await sleep(events.length ? 120 : Math.min(250 + idle * 50, 900)); }
    }
    if (!answer && !failed && !stopped) fail("No answer came back.");
  } catch (e) { fail(e.message); }
  finally { busy = false; stopping = false; await refresh(); input.focus(); }
}

// ---------- start
(async () => {
  await refresh();
  if (status?.isOwner && status.chatgpt.signedIn) await loadModels();
  else if (status && !status.chatgpt.signedIn && status.isOwner) show("connection");
  setInterval(() => { if (!busy) refresh(); }, 60_000);
})();
