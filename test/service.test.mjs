// End to end through the real service (nas/server-nas.mjs, staged as the package lays it out), with a
// fake OpenAI and the test playing the browser's part (running tools, posting results).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { startFakeOpenAI } from "../dev/fake-openai.mjs";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "synologpt-svc-"));
const DATA = path.join(TMP, "data"), FSROOT = path.join(TMP, "fs"), APP = path.join(TMP, "app");
const USER = "alex";
let openai, svc, port, secret;

function stage() {
  const files = [["nas/server-nas.mjs", "server-nas.mjs"], ["context/instructions.md", "context/instructions.md"],
    ...fs.readdirSync(path.join(ROOT, "lib")).filter((f) => f.endsWith(".mjs") && f !== "dsm.mjs").map((f) => [`lib/${f}`, `lib/${f}`])];
  for (const [from, to] of files) { fs.mkdirSync(path.dirname(path.join(APP, to)), { recursive: true }); fs.copyFileSync(path.join(ROOT, from), path.join(APP, to)); }
}
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); }); });

async function startService() {
  svc = spawn(process.execPath, [path.join(APP, "server-nas.mjs")], {
    env: { ...process.env, SYNOLOGPT_DATA_DIR: DATA, SYNOLOGPT_PORT: String(port), SYNOLOGPT_API_BASE: openai.url, SYNOLOGPT_FS_ROOT: FSROOT },
    stdio: ["ignore", "pipe", "inherit"] });
  await new Promise((resolve, reject) => {
    svc.stdout.on("data", (d) => { if (/listening/.test(d)) resolve(); });
    svc.on("exit", (c) => reject(new Error(`service exited (${c})`)));
  });
  secret = fs.readFileSync(path.join(DATA, "cgi-secret.header"), "utf8").trim().split(/:\s*/)[1];
}
async function stopService() { const done = new Promise((r) => svc.once("exit", r)); svc.kill(); await done; }

async function call(p, { method = "GET", body, query = {}, user = USER } = {}) {
  const r = await fetch(`http://127.0.0.1:${port}/?${new URLSearchParams({ p, ...query })}`, {
    method, headers: { "X-SynoloGPT-Secret": secret, "X-SynoloGPT-User": user, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined });
  const j = await r.json();
  if (!r.ok) { const e = new Error(j.error); e.status = r.status; throw e; }
  return j;
}
// Asks a question and plays the browser until the answer ends. Returns the events and the conversation.
async function ask(text, { conversation = null, model = "model-small" } = {}) {
  const start = await call("/api/turn", { method: "POST", body: { conversation, model, text } });
  const events = [];
  let after = start.from;
  for (;;) {
    const r = await call("/api/events", { query: { conversation: start.conversation, after: String(after) } });
    after = r.next;
    for (const e of r.events) {
      events.push(e);
      if (e.type === "tools_needed")
        await call("/api/tool-results", { method: "POST", body: { conversation: start.conversation, results: e.calls.map((c) => ({ call_id: c.call_id, output: '{"drives":2}' })) } });
    }
    if (events.some((e) => e.type === "end")) return { ...start, events, answer: events.filter((e) => e.type === "text").map((e) => e.delta).join("") };
  }
}

before(async () => {
  stage();
  fs.mkdirSync(DATA, { recursive: true });
  fs.mkdirSync(path.join(FSROOT, "volume1", "homes"), { recursive: true });
  fs.writeFileSync(path.join(DATA, "credential.json"), JSON.stringify({ client_id: "c", email: "alex@example.com", access_token: "a", refresh_token: "r",
    scope: "openid chatgpt.tokens.use.direct", expires_at: Date.now() + 86_400_000 }));
  fs.writeFileSync(path.join(DATA, "owner.json"), JSON.stringify({ user: USER }));
  openai = await startFakeOpenAI();
  port = await freePort();
  await startService();
});
after(async () => { await stopService(); await openai.close(); fs.rmSync(TMP, { recursive: true, force: true }); });

test("the default model is saved on the NAS and survives a restart", async () => {
  let m = await call("/api/models");
  assert.deepEqual(m.models.map((x) => x.id), ["model-big", "model-small"]);
  assert.equal(m.defaultModel, null);
  await call("/api/settings", { method: "POST", body: { defaultModel: "model-small" } });
  await stopService(); await startService();
  m = await call("/api/models");
  assert.equal(m.defaultModel, "model-small");
  await assert.rejects(call("/api/settings", { method: "POST", body: { defaultModel: "bad model!" } }), /bad model/);
});

test("other DSM users can't use or see the owner's settings", async () => {
  await assert.rejects(call("/api/settings", { user: "sam" }), (e) => e.status === 403);
});

test("a question with a tool call goes through the browser and comes back", async () => {
  const r = await ask("How are my drives?");
  assert.ok(r.events.some((e) => e.type === "tools_needed" && e.calls[0].name === "storage_health"));
  assert.equal(r.answer, "Both drives look healthy (model model-small).");
});

test("events are long-polled: the request waits for something to happen", async () => {
  const start = await call("/api/turn", { method: "POST", body: { model: "model-small", text: "drive check" } });
  let after = start.from, calls;
  while (!calls) {
    const r = await call("/api/events", { query: { conversation: start.conversation, after: String(after) } });
    after = r.next; calls = r.events.find((e) => e.type === "tools_needed")?.calls;
  }
  let settled = false;
  const waiting = call("/api/events", { query: { conversation: start.conversation, after: String(after) } }).then((r) => { settled = true; return r; });
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(settled, false, "returned while nothing was happening");
  await call("/api/tool-results", { method: "POST", body: { conversation: start.conversation, results: calls.map((c) => ({ call_id: c.call_id, output: "{}" })) } });
  const r = await waiting;
  assert.ok(r.events.length > 0);
  // An idle conversation answers at once.
  while (!(await call("/api/events", { query: { conversation: start.conversation, after: "0" } })).events.some((e) => e.type === "end"));
  const t = Date.now();
  await call("/api/events", { query: { conversation: start.conversation, after: "100000" } });
  assert.ok(Date.now() - t < 1000);
});

test("without a chats folder nothing is saved, and the page is told so", async () => {
  assert.deepEqual(await call("/api/chats"), { enabled: false, chats: [] });
  const s = await call("/api/settings");
  assert.equal(s.chatFolder, null);
});

test("a chats folder must be inside an existing shared folder", async () => {
  await assert.rejects(call("/api/settings", { method: "POST", body: { chatFolder: "/volume1/nope/x" } }), /no shared folder "nope"/);
  await assert.rejects(call("/api/settings", { method: "POST", body: { chatFolder: "/etc" } }), /inside a shared folder/);
});

test("saved chats can be listed, reopened after a restart, continued, deleted and cleared", async () => {
  const s = await call("/api/settings", { method: "POST", body: { chatFolder: "/volume1/homes/alex/SynoloGPT" } });
  assert.equal(s.folderOk, true);
  const first = await ask("How are my drives?");
  await ask("And the second one?", { conversation: first.conversation });
  const other = await ask("Hello there", { model: "model-big" });

  let list = (await call("/api/chats")).chats;
  assert.deepEqual(list.map((c) => [c.title, c.questions]), [["Hello there", 1], ["How are my drives?", 2]]);
  const file = path.join(FSROOT, "volume1", "homes", "alex", "SynoloGPT", `chat-${first.conversation}.json`);
  const saved = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.ok(!saved.history.some((h) => h.type === "reasoning"), "reasoning items aren't saved");
  assert.deepEqual(saved.turns[0].tools, [{ name: "storage_health", args: "{}", failed: false }]);

  await stopService(); await startService();
  const chat = await call("/api/chat", { query: { id: first.conversation } });
  assert.equal(chat.turns.length, 2);
  assert.equal(chat.turns[0].answer, "Both drives look healthy (model model-small).");
  // Continuing it sends the earlier conversation to the model.
  const third = await ask("Thanks", { conversation: first.conversation });
  assert.equal(third.conversation, first.conversation);
  assert.equal(third.restarted, false);
  const sent = openai.requests.at(-1).input;
  assert.ok(sent.some((i) => i.role === "user" && i.content === "How are my drives?"));
  assert.equal((await call("/api/chats")).chats.find((c) => c.id === first.conversation).questions, 3);

  // Another user can't open it.
  await assert.rejects(call("/api/chat", { query: { id: first.conversation }, user: "sam" }), (e) => e.status === 403);

  await call("/api/chats/delete", { method: "POST", body: { id: other.conversation } });
  list = (await call("/api/chats")).chats;
  assert.deepEqual(list.map((c) => c.id), [first.conversation]);
  assert.equal((await call("/api/chats/clear", { method: "POST" })).deleted, 1);
  assert.deepEqual((await call("/api/chats")).chats, []);
  await call("/api/settings", { method: "POST", body: { chatFolder: null } });
});

test("after a restart, an unsaved conversation starts again and says so", async () => {
  const first = await ask("Hello");
  await stopService(); await startService();
  const again = await ask("Still there?", { conversation: first.conversation });
  assert.equal(again.restarted, true);
  assert.notEqual(again.conversation, first.conversation);
});

test("requests without the service key are refused", async () => {
  const r = await fetch(`http://127.0.0.1:${port}/?p=/api/status`, { headers: { "X-SynoloGPT-User": USER, "X-SynoloGPT-Secret": "é".repeat(64) } });
  assert.equal(r.status, 403);
});
