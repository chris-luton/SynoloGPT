// Builds SynoloGPT-<version>.spk for DSM 7 (noarch). No toolkit or dependencies needed.
//   node nas/build-spk.mjs [version]        default: package.json version + "-" + synology.build, e.g. 0.1.0-0001
// Icons come from nas/icon/png (re-render them with nas/icon/render-icon.ps1 after changing icon.svg).
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const NAS = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(NAS);
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
const VERSION = process.argv[2] || `${PKG.version}-${String(PKG.synology.build).padStart(4, "0")}`;
if (!/^\d+(\.\d+)*-\d{4}$/.test(VERSION)) throw new Error(`Bad version ${VERSION}; use e.g. 0.1.0-0001`);
const ICONS = path.join(NAS, "icon", "png");
const OUT = path.join(NAS, "build", `SynoloGPT-${VERSION}.spk`);

// ---- minimal ustar writer (explicit modes, root ownership, LF-only scripts)
function header(name, size, mode, type) {
  const h = Buffer.alloc(512);
  const put = (s, off, len) => h.write(s, off, Math.min(Buffer.byteLength(s), len), "utf8");
  const oct = (n, len) => n.toString(8).padStart(len - 1, "0") + "\0";
  let prefix = "";
  if (Buffer.byteLength(name) > 100) { const i = name.lastIndexOf("/", 154); prefix = name.slice(0, i); name = name.slice(i + 1); }
  put(name, 0, 100);
  put(oct(mode, 8), 100, 8); put(oct(0, 8), 108, 8); put(oct(0, 8), 116, 8);
  put(oct(size, 12), 124, 12); put(oct(Math.floor(Date.now() / 1000), 12), 136, 12);
  h.fill(" ", 148, 156); put(type, 156, 1);
  put("ustar\0", 257, 6); put("00", 263, 2); put("root", 265, 32); put("root", 297, 32);
  put(prefix, 345, 155);
  let sum = 0; for (const b of h) sum += b;
  put(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8);
  return h;
}
function tar(entries) {   // entries: [{ name, data?: Buffer, mode, dir? }]
  const parts = [];
  for (const e of entries) {
    if (e.dir) { parts.push(header(e.name.replace(/\/?$/, "/"), 0, e.mode ?? 0o755, "5")); continue; }
    parts.push(header(e.name, e.data.length, e.mode ?? 0o644, "0"), e.data);
    const pad = (512 - (e.data.length % 512)) % 512; if (pad) parts.push(Buffer.alloc(pad));
  }
  parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}
const read = (...p) => fs.readFileSync(path.join(...p));
const text = (...p) => Buffer.from(fs.readFileSync(path.join(...p), "utf8").replace(/\r\n/g, "\n"));
// The page's ?v=dev addresses get the package version, so browsers fetch each update afresh.
const stamped = (...p) => Buffer.from(text(...p).toString().replaceAll("?v=dev", `?v=${VERSION}`));

// ---- package.tgz: app/ (the service) and ui/ (what DSM serves)
const app = [
  ["app/server-nas.mjs", text(NAS, "server-nas.mjs")],
  ["app/lib/chat.mjs", text(ROOT, "lib", "chat.mjs")],
  ["app/lib/chatgpt-auth.mjs", text(ROOT, "lib", "chatgpt-auth.mjs")],
  ["app/lib/chats.mjs", text(ROOT, "lib", "chats.mjs")],
  ["app/lib/tools.mjs", text(ROOT, "lib", "tools.mjs")],
  ["app/context/instructions.md", text(ROOT, "context", "instructions.md")],
];
const ui = [
  ["ui/index.html", stamped(NAS, "ui", "index.html")],
  ["ui/config", text(NAS, "ui", "config")],
  ["ui/launcher.js", text(NAS, "ui", "launcher.js")],
  ["ui/css/app.css", text(NAS, "ui", "css", "app.css")],
  ["ui/js/app.js", stamped(NAS, "ui", "js", "app.js")],
  ["ui/js/dsm.js", text(NAS, "ui", "js", "dsm.js")],
  ["ui/js/md.js", text(NAS, "ui", "js", "md.js")],
  ["ui/js/tools.js", text(ROOT, "lib", "tools.mjs")],
];
for (const s of [16, 24, 32, 48, 64, 72, 96, 128, 256]) ui.push([`ui/images/icon_${s}.png`, read(ICONS, `icon_${s}.png`)]);

const inner = [
  ...["app", "app/lib", "app/context", "ui", "ui/css", "ui/js", "ui/images"].map((name) => ({ name, dir: true })),
  ...app.map(([name, data]) => ({ name, data })),
  ...ui.map(([name, data]) => ({ name, data })),
  { name: "ui/api.cgi", data: text(NAS, "ui", "api.cgi"), mode: 0o755 },
];
const packageTgz = zlib.gzipSync(tar(inner), { level: 9 });

// ---- INFO and scripts
const INFO = [
  `package="SynoloGPT"`,
  `version="${VERSION}"`,
  `os_min_ver="7.0-40000"`,
  `displayname="SynoloGPT"`,
  `description="Ask about this NAS in plain language: health, storage, security, logs and settings. Read-only. Answers come from ChatGPT, using your ChatGPT plan. Not affiliated with Synology or OpenAI."`,
  `arch="noarch"`,
  `maintainer="${PKG.synology.maintainer}"`,
  ...(PKG.synology.maintainer_url ? [`maintainer_url="${PKG.synology.maintainer_url}"`] : []),
  `dsmuidir="ui"`,
  `dsmappname="SYNO.SDS.SynoloGPT.Instance"`,
  `install_dep_packages="Node.js_v26"`,
  `ctl_stop="yes"`,
  `checkport="no"`,
  `extractsize="${Math.ceil(inner.reduce((n, e) => n + (e.data?.length ?? 0), 0) / 1024)}"`,
  "",
].join("\n");
const noop = Buffer.from("#!/bin/sh\nexit 0\n");
const scripts = ["preinst", "postinst", "preuninst", "postuninst", "preupgrade", "postupgrade"].map((n) => ({ name: `scripts/${n}`, data: noop, mode: 0o755 }));

const spk = tar([
  { name: "INFO", data: Buffer.from(INFO) },
  { name: "package.tgz", data: packageTgz },
  { name: "scripts", dir: true },
  ...scripts,
  { name: "scripts/start-stop-status", data: text(NAS, "scripts", "start-stop-status"), mode: 0o755 },
  { name: "conf", dir: true },
  { name: "conf/privilege", data: text(NAS, "conf", "privilege") },
  { name: "PACKAGE_ICON.PNG", data: read(ICONS, "icon_64.png") },
  { name: "PACKAGE_ICON_256.PNG", data: read(ICONS, "icon_256.png") },
]);
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, spk);
console.log(`Built ${OUT} (${(spk.length / 1024).toFixed(0)} KB, package.tgz ${(packageTgz.length / 1024).toFixed(0)} KB)`);
