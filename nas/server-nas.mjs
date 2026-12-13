// SynoloGPT service (runs as the package's own user, listens on 127.0.0.1 only).
//
// The browser never talks to this process directly: DSM serves the app page, and every request goes
// through ui/api.cgi, which checks the DSM sign-in (authenticate.cgi) and forwards the request here
// with the DSM user name and a shared secret. This process:
//   - holds the ChatGPT sign-in (in the package's var folder, readable only by the package user),
//   - talks to OpenAI,
//   - never talks to DSM: the browser runs the read-only tools with the user's own session
//     and posts the results back.
// The first DSM user to connect ChatGPT becomes the owner; nobody else can use the assistant.

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import os from "node:os";
import { ChatGptAuth } from "./lib/chatgpt-auth.mjs";
import { runTurn, listModels } from "./lib/chat.mjs";
import { TOOLS } from "./lib/tools.mjs";

const PORT = Number(process.env.SYNOLOGPT_PORT || 8455);
const DATA = process.env.SYNOLOGPT_DATA_DIR;
if (!DATA) { console.error("SYNOLOGPT_DATA_DIR is not set"); process.exit(1); }
// The same loopback address the sign-in test proved. Nothing listens there on the user's PC: the browser
// shows "can't connect", and the user pastes that address back into the app.
const CALLBACK = "http://127.0.0.1:1455/auth/callback";
const SECRET_FILE = path.join(DATA, "cgi-secret");
const OWNER_FILE = path.join(DATA, "owner.json");
const NOTES_FILE = path.join(DATA, "notes.md");
const NOTES_MAX = 6000;
const NAS_NAME = process.env.SYNOLOGPT_NAS_NAME || os.hostname().split(".")[0];
const VERSION = process.env.SYNOLOGPT_VERSION || "dev";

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
const conversations = new Map();   // id -> { user, history, events, state, waiting, at }
let modelCache = null;

const log = (...a) => console.log(new Date().toISOString(), ...a);
const json = (res, status, body) => { res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }); res.end(JSON.stringify(body)); };
const readBody = (req) => new Promise((resolve, reject) => {
  let s = ""; req.setEncoding("utf8");
  req.on("data", (c) => { s += c; if (s.length > 400_000) { reject(new Error("too large")); req.destroy(); } });
  req.on("end", () => { try { resolve(s ? JSON.parse(s) : {}); } catch { reject(new Error("bad JSON")); } });
});
const same = (a, b) => typeof a === "string" && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

function startTurn(conv, model, text) {
  conv.state = "running"; conv.at = Date.now();
  const emit = (e) => conv.events.push(e);
  const before = conv.history.length;
  const abort = new AbortController(); conv.abort = abort;
  runTurn({ auth, model, instructions: instructions(), history: conv.history, userText: text, onEvent: emit, signal: abort.signal,
    executeTools: (calls) => new Promise((resolve, reject) => {
      // Hand the calls to the browser and wait for its results.
      conv.state = "tools"; conv.waiting = { ids: new Set(calls.map((c) => c.call_id)), resolve, reject };
      emit({ type: "tools_needed", calls });
      conv.toolTimer = setTimeout(() => { conv.waiting = null; reject(new Error("The browser didn't return tool results in time.")); }, 3 * 60_000);
    }),
  }).catch((e) => {
      // A stopped or failed turn leaves no trace in the conversation, so the question can be asked again.
      conv.history.length = before;
      if (abort.signal.aborted) emit({ type: "stopped" });
      else { emit({ type: "error", text: e.message }); log("turn failed:", e.message); }
    })
    .finally(() => { conv.state = "idle"; conv.waiting = null; conv.abort = null; clearTimeout(conv.toolTimer); emit({ type: "end" }); });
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
    if (p === "/api/models") {
      if (!modelCache || Date.now() - modelCache.at > 30 * 60_000) modelCache = { at: Date.now(), models: await listModels(auth) };
      return json(res, 200, { models: modelCache.models });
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
      if (typeof model !== "string" || !/^[\w.\-]{1,64}$/.test(model)) return json(res, 400, { error: "bad model" });
      let id = typeof conversation === "string" && conversations.has(conversation) ? conversation : null;
      if (!id) { id = crypto.randomUUID(); conversations.set(id, { user, history: [], events: [], state: "idle", at: Date.now() }); }
      const conv = conversations.get(id);
      if (conv.user !== user) return json(res, 403, { error: "forbidden" });
      if (conv.state !== "idle") return json(res, 409, { error: "Still answering the previous question." });
      const from = conv.events.length;
      startTurn(conv, model, text.trim());
      return json(res, 200, { conversation: id, from });
    }
    if (p === "/api/events") {
      const conv = conversations.get(url.searchParams.get("conversation"));
      if (!conv || conv.user !== user) return json(res, 404, { error: "unknown conversation" });
      const after = Math.max(0, Number(url.searchParams.get("after")) || 0);
      conv.at = Date.now();
      return json(res, 200, { events: conv.events.slice(after), next: conv.events.length, state: conv.state });
    }
    if (p === "/api/tool-results" && req.method === "POST") {
      const { conversation, results } = await readBody(req);
      const conv = conversations.get(conversation);
      if (!conv || conv.user !== user || !conv.waiting) return json(res, 409, { error: "No tool results are expected now." });
      if (!Array.isArray(results)) return json(res, 400, { error: "bad results" });
      const clean = results.filter((r) => conv.waiting.ids.has(r?.call_id) && typeof r.output === "string")
        .map((r) => ({ call_id: r.call_id, output: r.output.slice(0, 20000) }));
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
    json(res, 404, { error: "not found" });
  } catch (e) {
    log("request failed:", e.message);
    if (!res.headersSent) json(res, 500, { error: e.message }); else res.end();
  }
});

setInterval(() => { for (const [id, c] of conversations) if (c.state === "idle" && Date.now() - c.at > 2 * 3600_000) conversations.delete(id); }, 600_000).unref();
process.on("SIGTERM", () => { log("stopping"); process.exit(0); });
server.listen(PORT, "127.0.0.1", () => log(`SynoloGPT ${VERSION} listening on 127.0.0.1:${PORT}`));
