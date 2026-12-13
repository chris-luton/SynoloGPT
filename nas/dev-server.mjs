// Development rig: imitates DSM so the package's page and service can be tried on a PC before
// installing. It serves nas/ui at the DSM path, plays the part of api.cgi (as user "dev-admin"), and
// answers the page's /webapi/entry.cgi calls through lib/dsm.mjs, which signs in to a real NAS with a
// read-only account you configure (see the environment variables at the top of lib/dsm.mjs).
//   DSM_HOST=... DSM_USER=... DSM_PASSWORD=... node nas/dev-server.mjs
//   then open http://127.0.0.1:1456/webman/3rdparty/SynoloGPT/index.html
// The ChatGPT sign-in is kept in SYNOLOGPT_DATA_DIR (default: %LOCALAPPDATA%\synologpt or ~/synologpt).
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Dsm } from "../lib/dsm.mjs";

const NAS = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(NAS);
const DATA = process.env.SYNOLOGPT_DATA_DIR || path.join(process.env.LOCALAPPDATA || process.env.HOME || ".", "synologpt");
const PORT = 1456, SERVICE = 8455, BASE = "/webman/3rdparty/SynoloGPT/";
const dsm = new Dsm();

// Stage the service as the package lays it out (app/server-nas.mjs, app/lib, app/context).
const APP = path.join(NAS, "build", "dev-app");
for (const [from, to] of [[path.join(NAS, "server-nas.mjs"), "server-nas.mjs"], ...["chat.mjs", "chatgpt-auth.mjs", "tools.mjs"].map((f) => [path.join(ROOT, "lib", f), `lib/${f}`]),
  [path.join(ROOT, "context", "instructions.md"), "context/instructions.md"]]) {
  fs.mkdirSync(path.dirname(path.join(APP, to)), { recursive: true }); fs.copyFileSync(from, path.join(APP, to));
}
const svc = spawn(process.execPath, [path.join(APP, "server-nas.mjs")], {
  env: { ...process.env, SYNOLOGPT_DATA_DIR: DATA, SYNOLOGPT_PORT: String(SERVICE), SYNOLOGPT_VERSION: "dev" }, stdio: "inherit" });

const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".mjs": "text/javascript",".css": "text/css", ".png": "image/png" };
const body = (req) => new Promise((r) => { const c = []; req.on("data", (d) => c.push(d)); req.on("end", () => r(Buffer.concat(c))); });

http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  try {
    if (url.pathname === "/webman/login.cgi") { res.writeHead(200, { "Content-Type": "application/json" }); return res.end('{"SynoToken":"dev","success":true}'); }
    if (url.pathname === "/webapi/entry.cgi" && req.method === "POST") {
      const form = new URLSearchParams((await body(req)).toString());
      const { api, version, method, ...params } = Object.fromEntries(form);
      const r = await dsm.call(api, version, method, params);
      res.writeHead(200, { "Content-Type": "application/json" }); return res.end(JSON.stringify(r));
    }
    if (url.pathname === BASE + "api.cgi") {
      const hdr = fs.readFileSync(path.join(DATA, "cgi-secret.header"), "utf8").trim().split(/:\s*/);
      const r = await fetch(`http://127.0.0.1:${SERVICE}/${url.search}`, { method: req.method,
        headers: { "X-SynoloGPT-User": process.env.DEV_DSM_USER || "dev-admin", [hdr[0]]: hdr[1], "Content-Type": "application/json" },
        body: req.method === "POST" ? await body(req) : undefined });
      res.writeHead(r.status, { "Content-Type": "application/json" }); return res.end(await r.text());
    }
    if (url.pathname.startsWith(BASE)) {
      const rel = decodeURIComponent(url.pathname.slice(BASE.length)) || "index.html";
      if (rel.includes("..")) { res.writeHead(400); return res.end(); }
      let file = rel === "js/tools.js" ? path.join(ROOT, "lib", "tools.mjs")
        : rel.startsWith("images/") ? path.join(NAS, "icon", "png", path.basename(rel)) : path.join(NAS, "ui", rel);
      let data = fs.readFileSync(file);
      if (rel === "index.html" && url.searchParams.get("devask")) {   // dev only: ask a question automatically
        data = Buffer.from(data.toString().replace("</body>", `<script type="module">setTimeout(()=>{const i=document.getElementById("input");i.value=${JSON.stringify(url.searchParams.get("devask"))};document.getElementById("form").requestSubmit();},1500)</script></body>`));
      }
      res.writeHead(200, { "Content-Type": TYPES[path.extname(file)] || "application/octet-stream", "Cache-Control": "no-store" });
      return res.end(data);
    }
    res.writeHead(404); res.end();
  } catch (e) { res.writeHead(500, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: e.message })); }
}).listen(PORT, "127.0.0.1", () => console.log(`Dev rig on http://127.0.0.1:${PORT}${BASE}index.html`));

const stop = async () => { svc.kill(); await dsm.signOut(); process.exit(0); };
process.on("SIGINT", stop); process.on("SIGTERM", stop);
