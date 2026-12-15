import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { parseFolder, prepareFolder, ChatStore } from "../lib/chats.mjs";
import { shortenOldToolOutputs } from "../lib/chat.mjs";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "synologpt-test-"));

test("parseFolder accepts folders inside a shared folder only", () => {
  assert.deepEqual(parseFolder("/volume1/homes/alex/SynoloGPT"), { volume: "volume1", share: "homes", sub: ["alex", "SynoloGPT"] });
  assert.deepEqual(parseFolder("/volume2/SynoloGPT"), { volume: "volume2", share: "SynoloGPT", sub: [] });
  for (const bad of ["/volume1", "/etc/passwd", "volume1/x", "/volume1/x/../y", "/volume1/@eaDir/x", "/volume1/x/#recycle", "/volume1/x//y", "/volume1/a\\b", "/volume1/x/.ssh", null])
    assert.throws(() => parseFolder(bad), undefined, String(bad));
});

test("prepareFolder creates the folder and checks it can write there", () => {
  const root = tmp();
  fs.mkdirSync(path.join(root, "volume1", "homes"), { recursive: true });
  const dir = prepareFolder("/volume1/homes/alex/SynoloGPT", { root });
  assert.ok(fs.statSync(dir).isDirectory());
  assert.deepEqual(fs.readdirSync(dir), []);   // the test file is gone
  assert.throws(() => prepareFolder("/volume1/nope/x", { root }), /no shared folder "nope"/);
});

test("prepareFolder refuses a folder that leads outside the shared folder", (t) => {
  const root = tmp();
  fs.mkdirSync(path.join(root, "volume1", "share"), { recursive: true });
  fs.mkdirSync(path.join(root, "elsewhere"));
  try { fs.symlinkSync(path.join(root, "elsewhere"), path.join(root, "volume1", "share", "link"), "junction"); }
  catch { return t.skip("can't make links here"); }
  assert.throws(() => prepareFolder("/volume1/share/link", { root }), /outside the shared folder/);
});

test("ChatStore saves, lists per user, loads, deletes and clears", () => {
  const dir = tmp(), store = new ChatStore(dir);
  const ids = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
  store.save({ id: ids[0], user: "alex", title: "First", updated: "2026-01-01T00:00:00Z", turns: [{}], history: [{ type: "reasoning", encrypted_content: "x" }, { role: "user", content: "q" }] });
  store.save({ id: ids[1], user: "alex", title: "Second", updated: "2026-02-01T00:00:00Z", turns: [{}, {}], history: [] });
  store.save({ id: ids[2], user: "sam", title: "Other user", updated: "2026-03-01T00:00:00Z", turns: [], history: [] });
  fs.writeFileSync(path.join(dir, "notes.txt"), "not a chat");
  assert.deepEqual(store.list("alex").map((c) => [c.title, c.questions]), [["Second", 2], ["First", 1]]);
  assert.deepEqual(store.load(ids[0]).history, [{ role: "user", content: "q" }]);   // reasoning left out
  assert.equal(store.load(crypto.randomUUID()), null);
  assert.throws(() => store.load("../x"), /bad chat id/);
  store.remove(ids[0]);
  assert.deepEqual(store.list("alex").map((c) => c.title), ["Second"]);
  assert.equal(store.clear("alex"), 1);
  assert.deepEqual(store.list("alex"), []);
  assert.equal(store.list("sam").length, 1);   // other users' chats and other files stay
  assert.ok(fs.existsSync(path.join(dir, "notes.txt")));
});

test("shortenOldToolOutputs keeps the last two questions' results in full", () => {
  const big = "x".repeat(5000);
  const h = [];
  for (let i = 0; i < 3; i++) h.push({ role: "user", content: `q${i}` }, { type: "function_call_output", call_id: `c${i}`, output: big });
  shortenOldToolOutputs(h);
  assert.ok(h[1].output.length < 1700 && /shortened/.test(h[1].output));
  assert.equal(h[3].output, big);
  assert.equal(h[5].output, big);
});
