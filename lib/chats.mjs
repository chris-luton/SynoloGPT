// Saved chats (optional): one JSON file per chat, in a folder inside a shared folder that the owner
// chooses and lets the package's user write to. Nothing is saved until that is set up.
//
// A file holds what the page needs to show the chat again (questions, answers, which tools ran) and
// the conversation history the model needs to carry on. Encrypted reasoning items are left out: they
// may not be accepted later or by another model, and the chat works without them.

import fs from "node:fs";
import path from "node:path";

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const FILE = /^chat-([0-9a-f-]{36})\.json$/;
// One folder name: no separators or control characters, and not ".", "..", "@eaDir", "#recycle"...
const SEGMENT = /^(?![.@#])[^/\\\x00-\x1f:*?"<>|]{1,80}$/;

export const isChatId = (id) => typeof id === "string" && ID.test(id);

// Checks a folder path such as /volume1/homes/alex/SynoloGPT: it must be inside a shared folder.
// Returns the parts, or throws with a message for the owner.
export function parseFolder(p) {
  const m = typeof p === "string" && p.length <= 400 ? /^\/(volume\d{1,3})((?:\/[^/]+){1,8})$/.exec(p) : null;
  if (!m) throw new Error("Choose a folder inside a shared folder, for example /volume1/homes/you/SynoloGPT.");
  const parts = m[2].split("/").slice(1);
  if (!parts.every((s) => SEGMENT.test(s))) throw new Error("A folder name can't start with . @ or #, or contain \\ : * ? \" < > |.");
  return { volume: m[1], share: parts[0], sub: parts.slice(1) };
}

const permissionHelp = (share, user) =>
  `SynoloGPT can't write to the shared folder "${share}". In Control Panel > Shared Folder, select "${share}" and click Edit. ` +
  `On the Permissions tab, choose "System internal user" in the list at the top left, tick Read/Write for "${user}", and click Save. Then save this setting again.`;

// Makes sure the folder exists and the service can write there (with a test file). root lets the
// tests and the dev rig stand in a local folder for "/". Returns the folder's path on disk.
export function prepareFolder(p, { root = "/", user = "SynoloGPT" } = {}) {
  const { volume, share, sub } = parseFolder(p);
  const shareDir = path.join(root, volume, share);
  const fail = (e) => {
    if (["EACCES", "EPERM", "EROFS"].includes(e.code)) { const x = new Error(permissionHelp(share, user)); x.code = "permission"; throw x; }
    throw e;
  };
  try { if (!fs.statSync(shareDir).isDirectory()) throw Object.assign(new Error(), { code: "ENOENT" }); }
  catch (e) { if (e.code === "ENOENT" || e.code === "ENOTDIR") throw new Error(`There's no shared folder "${share}" on ${volume}.`); fail(e); }
  const dir = path.join(shareDir, ...sub);
  try {
    fs.mkdirSync(dir, { recursive: true });
    const real = fs.realpathSync(dir), realShare = fs.realpathSync(shareDir);
    if (real !== realShare && !real.startsWith(realShare + path.sep)) throw new Error(`That folder leads outside the shared folder "${share}".`);
    const probe = path.join(dir, `.synologpt-check-${process.pid}`);
    fs.writeFileSync(probe, "ok", { mode: 0o600 });
    fs.rmSync(probe, { force: true });
  } catch (e) { fail(e); }
  return dir;
}

export class ChatStore {
  constructor(dir) { this.dir = dir; this.meta = new Map(); }   // meta: file -> { mtimeMs, summary }

  #file(id) { if (!isChatId(id)) throw new Error("bad chat id"); return path.join(this.dir, `chat-${id}.json`); }

  save(chat) {
    const file = this.#file(chat.id);
    const body = { version: 1, ...chat, history: chat.history.filter((h) => h.type !== "reasoning") };
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(body), { mode: 0o600 });
    fs.renameSync(tmp, file);
  }

  load(id) {
    try { return JSON.parse(fs.readFileSync(this.#file(id), "utf8")); }
    catch (e) { if (e.code === "ENOENT") return null; throw e; }
  }

  // Summaries of one user's chats, most recent first.
  list(user) {
    const out = [];
    for (const name of fs.readdirSync(this.dir)) {
      if (!FILE.test(name)) continue;
      const file = path.join(this.dir, name);
      let st; try { st = fs.statSync(file); } catch { continue; }
      let m = this.meta.get(file);
      if (!m || m.mtimeMs !== st.mtimeMs) {
        let c; try { c = JSON.parse(fs.readFileSync(file, "utf8")); } catch { continue; }   // skip unreadable or half-written files
        m = { mtimeMs: st.mtimeMs, summary: { id: c.id, user: c.user, title: c.title, model: c.model, created: c.created, updated: c.updated, questions: c.turns?.length ?? 0 } };
        this.meta.set(file, m);
      }
      if (m.summary.user === user && isChatId(m.summary.id)) out.push(m.summary);
    }
    return out.sort((a, b) => String(b.updated).localeCompare(String(a.updated)));
  }

  remove(id) { fs.rmSync(this.#file(id), { force: true }); }

  // Deletes every saved chat of this user; returns how many.
  clear(user) {
    const chats = this.list(user);
    for (const c of chats) this.remove(c.id);
    return chats.length;
  }
}
