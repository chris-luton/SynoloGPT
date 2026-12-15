// SynoloGPT page logic.
// ?v= is replaced with the package version when the .spk is built, so an update is never mixed with
// files the browser cached from the previous version.
import { BrowserDsm, synoToken, forgetToken } from "./dsm.js?v=dev";
import { TOOLS, runTool } from "./tools.js?v=dev";
import { md, esc } from "./md.js?v=dev";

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
let defaultModel = null;   // saved on the NAS (Settings), so it's the same in every browser

// ---------- service calls (through api.cgi, which checks the DSM sign-in)
async function api(path, { method = "GET", body, query = {} } = {}) {
  const qs = new URLSearchParams({ p: path, ...query });
  const token = await synoToken();
  const r = await fetch(`api.cgi?${qs}`, {
    method, credentials: "same-origin", cache: "no-store",
    // api.cgi only accepts requests with this header (and JSON for POST): see the top of api.cgi.
    headers: { "X-Requested-With": "SynoloGPT", ...(token ? { "X-SYNO-TOKEN": token } : {}), ...(method === "POST" ? { "Content-Type": "application/json" } : {}) },
    body: method === "POST" ? JSON.stringify(body ?? {}) : undefined,
  });
  let j = null; try { j = await r.json(); } catch { /* not JSON */ }
  // api.cgi answers 200 and puts the real status here (see the top of api.cgi).
  const code = Number(r.headers.get("X-SynoloGPT-Status")) || r.status;
  if (code === 401 && j?.code === "dsm_auth") forgetToken();
  if (code >= 400) {
    const e = new Error(j?.error || `Request failed (HTTP ${code}). If SynoloGPT was just updated, reload the page with Ctrl+Shift+R.`);
    e.status = code; e.code = j?.code; e.diag = j?.diag; throw e;
  }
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
  if (page === "chats") loadChats();
  if (page === "settings") loadSettings();
}
document.querySelector(".nav").addEventListener("click", (e) => { const b = e.target.closest("button[data-page]"); if (b) show(b.dataset.page); });
document.body.addEventListener("click", (e) => { const b = e.target.closest("[data-go]"); if (b) show(b.dataset.go); });

// ---------- status
function setDot(id, cls, text) { $(`dot${id}`).className = `dot ${cls}`; $(`txt${id}`).textContent = text; }

async function refresh() {
  try { status = await api("/api/status"); }
  catch (e) {
    status = null;
    const signedOut = e.code === "dsm_auth", notAdmin = e.code === "not_admin";
    setDot("Dsm", "err", signedOut ? "DSM: not signed in" : notAdmin ? "DSM: not an administrator" : "Service unavailable");
    setDot("Gpt", "", "ChatGPT: unknown");
    banner("warn", signedOut ? "Your DSM session has ended." : notAdmin ? "SynoloGPT is for administrators." : "SynoloGPT isn't responding.",
      signedOut ? "Sign in to DSM again, then reopen SynoloGPT." : esc(e.message));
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
const ready = () => Boolean(status?.isOwner && status.chatgpt.signedIn);
function banner(kind, title, html) {
  $("chatBanner").innerHTML = kind ? `<div class="banner ${kind === "info" ? "info" : ""}"><div><b>${esc(title)}</b><div>${html}</div></div></div>` : "";
}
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
      <span class="help">Signs out and revokes SynoloGPT's access to your ChatGPT plan.</span></div>
      <div class="msg-err">${esc(errorText)}</div>`;
    $("disconnect").onclick = async () => {
      $("disconnect").disabled = true;
      try { await api("/api/signout", { method: "POST" }); } catch (e) { renderConnection(e.message); return; }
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
    try { const { url } = await api("/api/signin/start", { method: "POST" });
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

// ---------- models. The picker on the Assistant page and the one in Settings are the same setting:
// changing either saves it on the NAS as the default.
const modelPickers = () => [$("model"), $("defaultModel")];
async function loadModels() {
  let list;
  try { ({ models: list, defaultModel } = await api("/api/models")); }
  catch (e) { $("modelMsg").textContent = e.message; return; }
  const options = list.map((m) => `<option value="${esc(m.id)}">${esc(m.name)}</option>`).join("");
  const chosen = list.some((m) => m.id === defaultModel) ? defaultModel : list[0]?.id;
  for (const s of modelPickers()) { s.innerHTML = options; if (chosen) s.value = chosen; }
  $("modelMsg").textContent = defaultModel && chosen !== defaultModel ? "Your default model isn't offered by your ChatGPT account any more; choose another." : "";
}
async function chooseModel(id) {
  for (const s of modelPickers()) s.value = id;
  $("modelMsg").textContent = "";
  try { await api("/api/settings", { method: "POST", body: { defaultModel: id } }); defaultModel = id; }
  catch (e) { $("modelMsg").textContent = `The default model wasn't saved: ${e.message}`; }
}
for (const s of modelPickers()) s.onchange = () => chooseModel(s.value);

// ---------- chat
const input = $("input");
const grow = () => { input.style.height = "auto"; input.style.height = Math.min(input.scrollHeight, 180) + "px"; };
input.addEventListener("input", grow);
input.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); ask(); } });
$("form").onsubmit = (e) => { e.preventDefault(); if (busy) stop(); else ask(); };
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && busy) stop(); });
$("suggest").innerHTML = SUGGEST.map((s) => `<button type="button">${esc(s)}</button>`).join("");
$("suggest").onclick = (e) => { const b = e.target.closest("button"); if (b && !input.disabled) { input.value = b.textContent; ask(); } };
function clearChat() { conversation = null; $("thread").innerHTML = ""; $("welcome").hidden = false; }
$("newChat").onclick = () => {
  if (busy) return;
  if (conversation) api("/api/reset", { method: "POST", body: { conversation } }).catch(() => {});
  clearChat(); input.focus();
};

const scroller = $("chatScroll");
const nearBottom = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 160;
const toBottom = () => { scroller.scrollTop = scroller.scrollHeight; };
const THINKING = `<span class="thinking" aria-label="Working"><i></i><i></i><i></i></span>`;

function addTurn(role, text) {
  $("welcome").hidden = true;
  const t = document.createElement("div");
  t.className = `turn ${role}`;
  if (role === "user") { t.innerHTML = `<div class="bubble"></div>`; t.firstChild.textContent = text; }
  else t.innerHTML = `<img class="avatar" src="images/icon_64.png" alt=""><div class="body"><div class="who">SynoloGPT</div><div class="chips"></div>
    <div class="answer">${THINKING}</div></div>`;
  $("thread").appendChild(t); toBottom();
  return t;
}
function addNote(turn, text) { const n = document.createElement("div"); n.className = "note"; n.textContent = text; turn.querySelector(".body").appendChild(n); }
function addChip(chips, name, argsJson, state = "running") {
  const chip = document.createElement("span");
  chip.className = `chip ${state}`;
  let arg = ""; try { arg = Object.values(JSON.parse(argsJson || "{}")).filter((v) => v !== null && v !== "").join(", "); } catch { /* none */ }
  chip.textContent = (LABEL[name] ?? name) + (arg ? `: ${arg}` : "");
  chips.appendChild(chip);
  return chip;
}

// Shows a saved (or still remembered) chat: its questions, answers and which tools ran.
function showTurns(turns) {
  $("thread").innerHTML = "";
  $("welcome").hidden = turns.length > 0;
  for (const t of turns) {
    addTurn("user", t.question);
    const a = addTurn("assistant");
    for (const c of t.tools ?? []) addChip(a.querySelector(".chips"), c.name, c.args, c.failed ? "failed" : "");
    a.querySelector(".answer").innerHTML = md(t.answer ?? "");
    for (const n of t.notes ?? []) addNote(a, n);
  }
  toBottom();
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function runTools(calls, chips) {
  return Promise.all(calls.map(async (c) => {
    const chip = addChip(chips, c.name, c.arguments);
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
    if (start.restarted) addNote(turn, "SynoloGPT no longer had the earlier part of this chat (it restarted, or the chat sat unused for a long time), so this question started a new conversation.");
    conversation = start.conversation;
    let after = start.from, ended = false;
    while (!ended) {
      // The service holds this request until something happens, so there's no need to poll quickly.
      const { events, next, state } = await api("/api/events", { query: { conversation, after: String(after) } });
      after = next;
      for (const e of events) {
        const stick = nearBottom();
        if (e.type === "text") { answer += e.delta; answerEl.innerHTML = md(answer); }
        else if (e.type === "tools_needed") {
          if (!answer) answerEl.innerHTML = THINKING;
          const results = await runTools(e.calls, chips);
          try { await api("/api/tool-results", { method: "POST", body: { conversation, results } }); }
          catch (err) {
            // Don't leave the service waiting minutes for results that won't come.
            if (!stopping) { api("/api/stop", { method: "POST", body: { conversation } }).catch(() => {}); throw err; }
          }
        }
        else if (e.type === "notice") addNote(turn, e.text);
        else if (e.type === "error") fail(e.text);
        else if (e.type === "stopped") {
          stopped = true;
          addNote(turn, "Stopped. The question wasn't kept in the conversation; it's back in the box to send again.");
          turn.querySelector(".thinking")?.remove();
          if (!input.value) { input.value = text; grow(); }
        }
        else if (e.type === "end") ended = true;
        if (stick) toBottom();
      }
      if (!events.length && state === "idle") ended = true;   // ended without an "end" event: don't spin
      // While text is streaming, let a little gather before asking again.
      if (!ended) await sleep(events.length ? 150 : 50);
    }
    if (!answer && !failed && !stopped) fail("No answer came back.");
  } catch (e) { fail(e.message); }
  finally { busy = false; stopping = false; await refresh(); input.focus(); }
}

// ---------- saved chats
const when = (iso) => { const d = new Date(iso); return isNaN(d) ? "" : d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }); };
// A button that asks for a second click before doing something that can't be undone.
function confirmClick(button, label, action) {
  if (button.dataset.armed) { delete button.dataset.armed; clearTimeout(button._t); button.textContent = button.dataset.label; return action(); }
  button.dataset.label = button.textContent; button.dataset.armed = "1"; button.textContent = label;
  button._t = setTimeout(() => { delete button.dataset.armed; button.textContent = button.dataset.label; }, 4000);
}

async function loadChats() {
  const list = $("chatList"), msg = $("chatsMsg"), clear = $("clearChats");
  list.innerHTML = ""; clear.hidden = true; msg.innerHTML = "";
  if (!ready()) { msg.innerHTML = `<p class="help">Connect ChatGPT first.</p>`; return; }
  let r;
  try { r = await api("/api/chats"); }
  catch (e) { msg.innerHTML = `<p class="msg-err">${esc(e.message)}</p>`; return; }
  if (!r.enabled) {
    msg.innerHTML = `<div class="card"><p style="margin:0 0 10px">Saving chats is off. To keep chats so you can open and continue them later, choose a folder for them in Settings.</p>
      <button class="btn primary" type="button" data-go="settings">Open Settings</button></div>`;
    return;
  }
  if (r.error) msg.innerHTML = `<p class="msg-err">${esc(r.error)}</p>`;
  else if (!r.chats.length) msg.innerHTML = `<p class="help">No saved chats yet. Chats are saved to <code>${esc(r.folder)}</code> after each answer.</p>`;
  else msg.innerHTML = `<p class="help" style="margin:0 0 10px">Saved in <code>${esc(r.folder)}</code>.</p>`;
  clear.hidden = !r.chats.length;
  list.innerHTML = r.chats.map((c) => `<li data-id="${esc(c.id)}"${c.id === conversation ? ' aria-current="true"' : ""}>
      <button type="button" class="open" data-act="open"><b>${esc(c.title || "Untitled chat")}</b>
        <small>${esc(when(c.updated))} · ${c.questions} question${c.questions === 1 ? "" : "s"}${c.model ? ` · ${esc(c.model)}` : ""}${c.id === conversation ? " · open now" : ""}</small></button>
      <button type="button" class="btn" data-act="delete">Delete</button></li>`).join("");
}
$("chatList").onclick = async (e) => {
  const b = e.target.closest("button[data-act]"); if (!b) return;
  const id = b.closest("li").dataset.id;
  if (b.dataset.act === "open") return openChat(id);
  confirmClick(b, "Delete?", async () => {
    b.disabled = true;
    try { await api("/api/chats/delete", { method: "POST", body: { id } }); }
    catch (err) { b.disabled = false; $("chatsMsg").innerHTML = `<p class="msg-err">${esc(err.message)}</p>`; return; }
    if (id === conversation) clearChat();
    loadChats();
  });
};
$("clearChats").onclick = () => confirmClick($("clearChats"), "Delete all saved chats?", async () => {
  if (busy) { $("chatsMsg").innerHTML = `<p class="msg-err">Wait for the current answer to finish, or stop it, first.</p>`; return; }
  try { await api("/api/chats/clear", { method: "POST" }); }
  catch (err) { $("chatsMsg").innerHTML = `<p class="msg-err">${esc(err.message)}</p>`; return; }
  clearChat();
  loadChats();
});
async function openChat(id) {
  if (busy) { $("chatsMsg").innerHTML = `<p class="msg-err">Wait for the current answer to finish, or stop it, first.</p>`; return; }
  let c;
  try { c = await api("/api/chat", { query: { id } }); }
  catch (e) { $("chatsMsg").innerHTML = `<p class="msg-err">${esc(e.message)}</p>`; return; }
  conversation = c.conversation;
  showTurns(c.turns ?? []);
  show("chat");
}

// ---------- settings: saved chats folder
let shares = null;
async function loadShares() {
  if (shares) return shares;
  const r = await dsm.call("SYNO.Core.Share", 1, "list", { shareType: "all", additional: ["hidden"] });
  if (!r.success) throw new Error(`Couldn't list shared folders (DSM error ${r.error?.code}).`);
  shares = (r.data?.shares ?? []).filter((s) => s.vol_path && s.name).sort((a, b) => a.name.localeCompare(b.name));
  return shares;
}
const subPath = () => $("subfolder").value.trim().replace(/\\/g, "/").split("/").map((s) => s.trim()).filter(Boolean).join("/");
function chosenFolder() {
  const s = shares?.find((x) => x.name === $("share").value);
  return s ? `${s.vol_path}/${s.name}${subPath() ? `/${subPath()}` : ""}` : "";
}
const showPath = () => { const f = chosenFolder(); $("folderPath").innerHTML = f ? `Chats will be saved in <code>${esc(f)}</code>` : ""; };
$("share").onchange = () => {
  // A home folder lives at homes/<user>.
  if ($("share").value === "homes" && !$("subfolder").value.trim() && status?.user) $("subfolder").value = `${status.user}/SynoloGPT`;
  showPath();
};
$("subfolder").oninput = showPath;

function renderFolderState(s) {
  $("svcUser").textContent = s.serviceUser || "SynoloGPT";
  $("offFolder").hidden = !s.chatFolder;
  $("folderErr").textContent = s.chatFolder && !s.folderOk ? s.folderError : "";
  $("folderState").innerHTML = !s.chatFolder ? `<span class="tag">Off</span>`
    : s.folderOk ? `<span class="tag ok">On</span> saving to <code>${esc(s.chatFolder)}</code>`
    : `<span class="tag err">Can't save</span> <code>${esc(s.chatFolder)}</code>`;
}
async function loadSettings() {
  $("folderErr").textContent = "";
  if (ready() && !$("defaultModel").options.length) loadModels();
  let s;
  try { s = await api("/api/settings"); renderFolderState(s); }
  catch (e) { $("folderState").textContent = "Unavailable"; $("folderErr").textContent = e.message; return; }
  try {
    const list = await loadShares();
    $("share").innerHTML = list.map((x) => `<option value="${esc(x.name)}">${esc(x.name)}</option>`).join("");
    const m = /^\/volume\d+\/([^/]+)\/?(.*)$/.exec(s.chatFolder || "");
    if (m && list.some((x) => x.name === m[1])) { $("share").value = m[1]; $("subfolder").value = m[2]; }
    else if (list.some((x) => x.name === "SynoloGPT")) $("share").value = "SynoloGPT";
    showPath();
  } catch (e) { $("folderErr").textContent = e.message; }
}
$("saveFolder").onclick = async () => {
  const folder = chosenFolder();
  if (!folder) { $("folderErr").textContent = "Choose a shared folder first."; return; }
  $("saveFolder").disabled = true; $("folderErr").textContent = "";
  try { renderFolderState(await api("/api/settings", { method: "POST", body: { chatFolder: folder } })); }
  catch (e) { $("folderErr").textContent = e.message; }
  finally { $("saveFolder").disabled = false; }
};
$("offFolder").onclick = async () => {
  try { renderFolderState(await api("/api/settings", { method: "POST", body: { chatFolder: null } })); }
  catch (e) { $("folderErr").textContent = e.message; }
};

// ---------- start
(async () => {
  await refresh();
  if (ready()) await loadModels();
  else if (status && !status.chatgpt.signedIn && status.isOwner) show("connection");
  setInterval(() => { if (!busy) refresh(); }, 60_000);
})();
