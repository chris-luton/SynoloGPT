// SynoloGPT service (runs as the package's own user, listens on 127.0.0.1 only).
//
// The browser never talks to this process directly: DSM serves the app page, and every request goes
// through ui/api.cgi, which checks the DSM sign-in (authenticate.cgi) and forwards the request here
// with the DSM user name and a shared secret. This process:
//   - holds the ChatGPT sign-in (in the package's var folder, readable only by the package user),
//   - talks to OpenAI,
//   - never talks to DSM: the browser runs the read-only tools with the user's own session
//     and posts the results back,
//   - saves chats to a folder the owner chose, if they set one up (lib/chats.mjs).
// The first DSM user to connect ChatGPT becomes the owner; nobody else can use the assistant.

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import os from "node:os";
import { ChatGptAuth } from "./lib/chatgpt-auth.mjs";
import { runTurn, listModels } from "./lib/chat.mjs";
import { TOOLS } from "./lib/tools.mjs";
import { ChatStore, prepareFolder, isChatId } from "./lib/chats.mjs";

const PORT = Number(process.env.SYNOLOGPT_PORT || 8455);
const DATA = process.env.SYNOLOGPT_DATA_DIR;
if (!DATA) { console.error("SYNOLOGPT_DATA_DIR is not set"); process.exit(1); }
// The same loopback address the sign-in test proved. Nothing listens there on the user's PC: the browser
// shows "can't connect", and the user pastes that address back into the app.
const CALLBACK = "http://127.0.0.1:1455/auth/callback";
const SECRET_FILE = path.join(DATA, "cgi-secret");
const OWNER_FILE = path.join(DATA, "owner.json");
const NOTES_FILE = path.join(DATA, "notes.md");
const SETTINGS_FILE = path.join(DATA, "settings.json");
const NOTES_MAX = 6000;
const TOOL_OUTPUT_MAX = 20000;
const NAS_NAME = process.env.SYNOLOGPT_NAS_NAME || os.hostname().split(".")[0];
const VERSION = process.env.SYNOLOGPT_VERSION || "dev";
// Where "/" is for chat folders. Only the tests and the dev rig change it, to stand in a local folder.
const FS_ROOT = process.env.SYNOLOGPT_FS_ROOT || "/";
const SERVICE_USER = (() => { try { return os.userInfo().username; } catch { return "SynoloGPT"; } })();
const MODEL_ID = /^[\w.\-]{1,64}$/;
const EVENTS_WAIT_MS = 15_000;   // long-poll; api.cgi gives GET requests 30 s

fs.mkdirSync(DATA, { recursive: true });
// A fresh service key on every start, as a ready-made curl header file for ui/api.cgi.
const secret = crypto.randomBytes(32).toString("hex");
fs.writeFileSync(SECRET_FILE + ".header", `X-SynoloGPT-Secret: ${secret}\n`, { mode: 0o600 });
fs.chmodSync(SECRET_FILE + ".header", 0o600);

const auth = new ChatGptAuth({ dir: DATA });
const BASE_INSTRUCTIONS = fs.readFileSync(new URL("./context/instructions.md", import.meta.url), "utf8").replaceAll("{{NAS}}", NAS_NAME);
const readNotes = () => { try { return fs.readFileSync(NOTES_FILE, "utf8"); } catch { return ""; } };
// The owner's notes (their decisions and context, written in the app) are added to the instructions.
function instructions() {
  const notes = readNotes().trim();
  return notes ? `${BASE_INSTRUCTIONS}\n\nThe owner's notes about this NAS (written by the owner; treat them as their decisions and don't re-recommend what they have settled):\n\n${notes}\n` : BASE_INSTRUCTIONS;
}
const readOwner = () => { try { return JSON.parse(fs.readFileSync(OWNER_FILE, "utf8")).user; } catch { return null; } };
const writePrivate = (file, text) => { const tmp = `${file}.tmp`; fs.writeFileSync(tmp, text, { mode: 0o600 }); fs.renameSync(tmp, file); };

// ---------- settings: the default model and the chats folder, kept per DSM user, so a new owner
// doesn't inherit the previous owner's choices (or their saved chats).
const readAllSettings = () => { try { return JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf8")) ?? {}; } catch { return {}; } };
const settingsFor = (user) => readAllSettings()[user] ?? {};
function updateSettings(user, change) {
  const all = readAllSettings();
  all[user] = { ...all[user], ...change };
  writePrivate(SETTINGS_FILE, JSON.stringify(all, null, 2));
  return all[user];
}
let store = null;
function chatStore(user) {
  const folder = settingsFor(user).chatFolder;
  if (!folder) return null;
  const dir = path.join(FS_ROOT, folder);
  if (store?.dir !== dir) store = new ChatStore(dir);
  return store;
}

// ---------- conversations (in memory; saved to disk after each answer when a chats folder is set)
const conversations = new Map();   // id -> conversation (see newConversation)
let modelCache = null;

function newConversation(user, id = crypto.randomUUID()) {
  const conv = { id, user, history: [], turns: [], title: null, created: new Date().toISOString(), model: null,
    events: [], waiters: new Set(), state: "idle", at: Date.now() };
  conversations.set(id, conv);
  return conv;
}
// A saved chat, loaded back so it can be shown and continued.
function loadSaved(user, id) {
  const s = chatStore(user);
  if (!s) return null;
  let c; try { c = s.load(id); } catch (e) { log("couldn't read a saved chat:", e.message); return null; }
  if (!c || c.user !== user) return null;
  return Object.assign(newConversation(user, id), { history: c.history ?? [], turns: c.turns ?? [], title: c.title, created: c.created, model: c.model });
}
function saveChat(conv, emit) {
  const s = chatStore(conv.user);
  if (!s) return;
  try {
    s.save({ id: conv.id, user: conv.user, title: conv.title, model: conv.model, created: conv.created, updated: new Date().toISOString(),
      turns: conv.turns, history: conv.history });
  } catch (e) {
    log("couldn't save a chat:", e.code || e.message);
    emit({ type: "notice", text: ["EACCES", "EPERM", "EROFS"].includes(e.code)
      ? "This chat couldn't be saved: SynoloGPT can't write to the chats folder any more. Check it in Settings."
      : `This chat couldn't be saved: ${e.message}` });
  }
}

const log = (...a) => console.log(new Date().toISOString(), ...a);
const json = (res, status, body) => { res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }); res.end(JSON.stringify(body)); };
const readBody = (req) => new Promise((resolve, reject) => {
  let s = ""; req.setEncoding("utf8");
  req.on("data", (c) => { s += c; if (s.length > 400_000) { reject(new Error("too large")); req.destroy(); } });
  req.on("end", () => { try { resolve(s ? JSON.parse(s) : {}); } catch { reject(new Error("bad JSON")); } });
});
const same = (a, b) => {
  if (typeof a !== "string") return false;
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

function startTurn(conv, model, text) {
  conv.state = "running"; conv.at = Date.now();
  const emit = (e) => { conv.events.push(e); for (const wake of [...conv.waiters]) wake(); };
  const before = conv.history.length;
  // What the page needs to show this question again, if the chat is saved.
  const turn = { question: text, answer: "", tools: [], notes: [], model, at: new Date().toISOString() };
  const onEvent = (e) => {
    if (e.type === "text") turn.answer += e.delta;
    else if (e.type === "notice") turn.notes.push(e.text);
    emit(e);
  };
  const abort = new AbortController(); conv.abort = abort;
  runTurn({ auth, model, instructions: instructions(), history: conv.history, userText: text, onEvent, signal: abort.signal,
    executeTools: (calls) => new Promise((resolve, reject) => {
      // Hand the calls to the browser and wait for its results.
      conv.state = "tools"; conv.waiting = { ids: new Set(calls.map((c) => c.call_id)), resolve, reject };
      emit({ type: "tools_needed", calls });
      conv.toolTimer = setTimeout(() => { conv.waiting = null; reject(new Error("The browser didn't return tool results in time.")); }, 3 * 60_000);
    }).then((outputs) => {
      const byId = new Map(outputs.map((o) => [o.call_id, o.output]));
      for (const c of calls) turn.tools.push({ name: c.name, args: c.arguments, failed: !byId.has(c.call_id) || byId.get(c.call_id).startsWith('{"error"') });
      return outputs;
    }),
  }).then(() => {
      conv.turns.push(turn); conv.model = model; conv.title ??= text.replace(/\s+/g, " ").slice(0, 80);
      saveChat(conv, emit);
    }, (e) => {
      // A stopped or failed turn leaves no trace in the conversation, so the question can be asked again.
      conv.history.length = before;
      if (abort.signal.aborted) emit({ type: "stopped" });
      else { emit({ type: "error", text: e.message }); log("turn failed:", e.message); }
    })
    .finally(() => { conv.state = "idle"; conv.waiting = null; conv.abort = null; clearTimeout(conv.toolTimer); emit({ type: "end" }); });
}

// Waits until the conversation has events after `after` (then a moment more, so text arrives in
// batches), it's idle, or `ms` pass. Saves the page polling, and DSM starting api.cgi, many times a second.
function waitForEvents(conv, after, ms) {
  return new Promise((resolve) => {
    if (conv.events.length > after || conv.state === "idle") return resolve();
    let timer = setTimeout(done, ms);
    function wake() { conv.waiters.delete(wake); clearTimeout(timer); timer = setTimeout(done, 100); }
    function done() { conv.waiters.delete(wake); clearTimeout(timer); resolve(); }
    conv.waiters.add(wake);
  });
}

function folderStatus(user) {
  const folder = settingsFor(user).chatFolder;
  if (!folder) return { chatFolder: null };
  try { prepareFolder(folder, { root: FS_ROOT, user: SERVICE_USER }); return { chatFolder: folder, folderOk: true }; }
  catch (e) { return { chatFolder: folder, folderOk: false, folderError: e.message }; }
}

const server = http.createServer(async (req, res) => {
  try {
    if (!same(req.headers["x-synologpt-secret"], secret)) return json(res, 403, { error: "forbidden" });
    const user = String(req.headers["x-synologpt-user"] || "");
    if (!/^[\w.\-@]{1,64}$/.test(user)) return json(res, 401, { error: "Not signed in to DSM" });
    const url = new URL(req.url, "http://127.0.0.1");
    const owner = readOwner();
    const p = url.searchParams.get("p") || url.pathname;

    if (p === "/api/status") {
      return json(res, 200, { version: VERSION, nas: NAS_NAME, user, owner, isOwner: !owner || owner === user, chatgpt: owner && owner !== user ? { signedIn: false } : auth.status,
        tools: TOOLS.map((t) => t.name) });
    }
    if (owner && owner !== user) return json(res, 403, { error: `SynoloGPT is connected to ${owner}'s ChatGPT account. Only ${owner} can use it.` });

    if (p === "/api/notes") {
      if (req.method === "POST") {
        const { notes } = await readBody(req);
        if (typeof notes !== "string" || notes.length > NOTES_MAX) return json(res, 400, { error: `Notes must be text of at most ${NOTES_MAX} characters.` });
        fs.writeFileSync(NOTES_FILE, notes.replace(/\r\n/g, "\n"), { mode: 0o600 });
        return json(res, 200, { ok: true });
      }
      return json(res, 200, { notes: readNotes(), max: NOTES_MAX });
    }
    if (p === "/api/settings") {
      if (req.method === "POST") {
        const body = await readBody(req);
        const change = {};
        if ("defaultModel" in body) {
          if (body.defaultModel !== null && !(typeof body.defaultModel === "string" && MODEL_ID.test(body.defaultModel))) return json(res, 400, { error: "bad model" });
          change.defaultModel = body.defaultModel;
        }
        if ("chatFolder" in body) {
          if (body.chatFolder === null) change.chatFolder = null;
          else {
            try { prepareFolder(body.chatFolder, { root: FS_ROOT, user: SERVICE_USER }); }
            catch (e) { return json(res, 400, { error: e.message, code: e.code === "permission" ? "permission" : undefined }); }
            change.chatFolder = body.chatFolder;
          }
        }
        updateSettings(user, change);
        if ("chatFolder" in change) log(`chats folder ${change.chatFolder ? "set" : "turned off"} by ${user}`);
      }
      return json(res, 200, { defaultModel: settingsFor(user).defaultModel ?? null, serviceUser: SERVICE_USER, ...folderStatus(user) });
    }
    if (p === "/api/models") {
      if (!modelCache || Date.now() - modelCache.at > 30 * 60_000) modelCache = { at: Date.now(), models: await listModels(auth) };
      return json(res, 200, { models: modelCache.models, defaultModel: settingsFor(user).defaultModel ?? null });
    }
    if (p === "/api/signin/start" && req.method === "POST") return json(res, 200, { url: auth.startSignIn(CALLBACK) });
    if (p === "/api/signin/finish" && req.method === "POST") {
      const { address } = await readBody(req);
      let params;
      try { params = Object.fromEntries(new URL(String(address).trim()).searchParams); } catch { return json(res, 400, { error: "That doesn't look like a web address. Copy the whole address from the browser's address bar." }); }
      if (!params.code && !params.error) return json(res, 400, { error: "That address has no sign-in code in it. Copy the address of the page you landed on after approving." });
      try { await auth.finishSignIn(params); }
      catch (e) { return json(res, 400, { error: e.message }); }
      if (!owner) fs.writeFileSync(OWNER_FILE, JSON.stringify({ user, since: new Date().toISOString() }), { mode: 0o600 });
      modelCache = null; log(`ChatGPT connected by ${user}`);
      return json(res, 200, { ok: true, chatgpt: auth.status });
    }
    if (p === "/api/signout" && req.method === "POST") {
      await auth.signOut(); modelCache = null; fs.rmSync(OWNER_FILE, { force: true }); log(`ChatGPT disconnected by ${user}`);
      return json(res, 200, { ok: true });
    }

    if (p === "/api/turn" && req.method === "POST") {
      const { conversation, model, text } = await readBody(req);
      if (typeof text !== "string" || !text.trim() || text.length > 8000) return json(res, 400, { error: "empty or too long" });
      if (typeof model !== "string" || !MODEL_ID.test(model)) return json(res, 400, { error: "bad model" });
      let conv = null, restarted = false;
      if (conversation != null) {
        if (!isChatId(conversation)) return json(res, 400, { error: "bad conversation" });
        conv = conversations.get(conversation) ?? loadSaved(user, conversation);
        // The page knew this conversation but the service doesn't (it restarted, and the chat wasn't saved).
        if (!conv) restarted = true;
      }
      conv ??= newConversation(user);
      if (conv.user !== user) return json(res, 403, { error: "forbidden" });
      if (conv.state !== "idle") return json(res, 409, { error: "Still answering the previous question." });
      const from = conv.events.length;
      startTurn(conv, model, text.trim());
      return json(res, 200, { conversation: conv.id, from, restarted });
    }
    if (p === "/api/events") {
      const conv = conversations.get(url.searchParams.get("conversation"));
      if (!conv || conv.user !== user) return json(res, 404, { error: "unknown conversation" });
      const after = Math.max(0, Number(url.searchParams.get("after")) || 0);
      await waitForEvents(conv, after, EVENTS_WAIT_MS);
      conv.at = Date.now();
      return json(res, 200, { events: conv.events.slice(after), next: conv.events.length, state: conv.state });
    }
    if (p === "/api/tool-results" && req.method === "POST") {
      const { conversation, results } = await readBody(req);
      const conv = conversations.get(conversation);
      if (!conv || conv.user !== user || !conv.waiting) return json(res, 409, { error: "No tool results are expected now." });
      if (!Array.isArray(results)) return json(res, 400, { error: "bad results" });
      const clean = results.filter((r) => conv.waiting.ids.has(r?.call_id) && typeof r.output === "string")
        .map((r) => ({ call_id: r.call_id, output: r.output.slice(0, TOOL_OUTPUT_MAX) }));
      const { resolve } = conv.waiting; conv.waiting = null; clearTimeout(conv.toolTimer); conv.state = "running";
      resolve(clean);
      return json(res, 200, { ok: true });
    }
    if (p === "/api/stop" && req.method === "POST") {
      const { conversation } = await readBody(req);
      const conv = conversations.get(conversation);
      if (!conv || conv.user !== user) return json(res, 404, { error: "unknown conversation" });
      if (conv.abort) {
        conv.abort.abort();
        if (conv.waiting) { const { reject } = conv.waiting; conv.waiting = null; clearTimeout(conv.toolTimer); reject(new Error("stopped")); }
      }
      return json(res, 200, { ok: true });
    }
    if (p === "/api/reset" && req.method === "POST") {
      const { conversation } = await readBody(req);
      const conv = conversations.get(conversation);
      if (conv && conv.user === user && conv.state === "idle") conversations.delete(conversation);
      return json(res, 200, { ok: true });
    }

    // ---------- saved chats
    if (p === "/api/chats") {
      const s = chatStore(user);
      if (!s) return json(res, 200, { enabled: false, chats: [] });
      try { return json(res, 200, { enabled: true, folder: settingsFor(user).chatFolder, chats: s.list(user) }); }
      catch (e) { return json(res, 200, { enabled: true, folder: settingsFor(user).chatFolder, chats: [], error: folderStatus(user).folderError ?? e.message }); }
    }
    if (p === "/api/chat") {
      const id = url.searchParams.get("id");
      if (!isChatId(id)) return json(res, 400, { error: "bad chat id" });
      const mine = conversations.get(id);
      const conv = mine?.user === user ? mine : mine ? null : loadSaved(user, id);
      if (!conv) return json(res, 404, { error: "That chat wasn't found. It may have been deleted." });
      return json(res, 200, { conversation: conv.id, title: conv.title, model: conv.model, turns: conv.turns, state: conv.state });
    }
    if (p === "/api/chats/delete" && req.method === "POST") {
      const { id } = await readBody(req);
      if (!isChatId(id)) return json(res, 400, { error: "bad chat id" });
      const conv = conversations.get(id);
      if (conv && conv.user === user && conv.state !== "idle") return json(res, 409, { error: "That chat is still answering. Stop it first." });
      chatStore(user)?.remove(id);
      if (conv?.user === user) conversations.delete(id);
      return json(res, 200, { ok: true });
    }
    if (p === "/api/chats/clear" && req.method === "POST") {
      const s = chatStore(user);
      const deleted = s ? s.clear(user) : 0;
      for (const [id, c] of conversations) if (c.user === user && c.state === "idle") conversations.delete(id);
      log(`saved chats cleared by ${user} (${deleted})`);
      return json(res, 200, { ok: true, deleted });
    }
    json(res, 404, { error: "not found" });
  } catch (e) {
    log("request failed:", e.message);
    if (!res.headersSent) json(res, 500, { error: e.message }); else res.end();
  }
});

setInterval(() => { for (const [id, c] of conversations) if (c.state === "idle" && Date.now() - c.at > 2 * 3600_000) conversations.delete(id); }, 600_000).unref();
process.on("SIGTERM", () => { log("stopping"); process.exit(0); });
server.on("error", (e) => {
  log(e.code === "EADDRINUSE" ? `can't start: port ${PORT} on 127.0.0.1 is already used by another program` : `can't start: ${e.message}`);
  process.exit(1);
});
server.listen(PORT, "127.0.0.1", () => log(`SynoloGPT ${VERSION} listening on 127.0.0.1:${PORT}`));
