// Read-only Node client for the DSM Web API. Used only by the development rig (nas/dev-server.mjs);
// the installed package never signs in to DSM itself.
//
// Configuration (environment):
//   DSM_HOST         NAS address, e.g. 192.0.2.10 or nas.example.com (required)
//   DSM_PORT         HTTPS port (default 5001)
//   DSM_CERT_NAME    name to check the NAS certificate against, when DSM_HOST is an IP address
//                    (default: DSM_HOST). There is no "ignore certificate errors" option.
//   DSM_CRED_TARGET  Windows only: a Credential Manager entry holding the user name and password, or
//   DSM_USER / DSM_PASSWORD  the user name and password themselves.
// Use a dedicated account. The password is read at sign-in and never logged.
//
// - Refuses any method that isn't a read.
// - Avoids repeated failed sign-ins (DSM's Auto Block can ban an address): after one failed sign-in
//   it stops trying until restarted.

import https from "node:https";
import { execFileSync } from "node:child_process";

const READ_METHOD = /^(get|list|load|info|load_info|status|query|get_[a-z_]+|list_[a-z_]+|[a-z]+_get)$/;
const SIGNIN_ERRORS = { 400: "wrong user name or password", 401: "account disabled", 402: "permission denied", 403: "2-step verification required",
  404: "2-step verification failed", 406: "2-step verification enforced", 407: "this address is blocked", 408: "password expired", 409: "password must be changed", 410: "password must be changed" };

export class Dsm {
  constructor({ host = process.env.DSM_HOST, port = Number(process.env.DSM_PORT || 5001), certName = process.env.DSM_CERT_NAME || process.env.DSM_HOST,
    credentialTarget = process.env.DSM_CRED_TARGET, idleMinutes = 10 } = {}) {
    if (!host) throw new Error("Set DSM_HOST (and DSM_USER/DSM_PASSWORD or DSM_CRED_TARGET) to use the DSM client");
    Object.assign(this, { host, port, certName, credentialTarget, idleMs: idleMinutes * 60_000 });
    this.session = null;        // { sid, token }
    this.signinBlocked = null;  // message after a failed sign-in
    this.idleTimer = null;
  }

  #readCredential() {
    if (process.env.DSM_USER && process.env.DSM_PASSWORD) return { account: process.env.DSM_USER, passwd: process.env.DSM_PASSWORD };
    if (!this.credentialTarget || process.platform !== "win32") throw new Error("Set DSM_USER and DSM_PASSWORD, or DSM_CRED_TARGET on Windows");
    // Windows Credential Manager read. Output: user name, newline, password.
    const ps = `
$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @"
using System; using System.Runtime.InteropServices;
public static class CredRd {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  public struct CREDENTIAL { public int Flags; public int Type; public string TargetName; public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten; public int CredentialBlobSize; public IntPtr CredentialBlob;
    public int Persist; public int AttributeCount; public IntPtr Attributes; public string TargetAlias; public string UserName; }
  [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)] public static extern bool CredRead(string t, int type, int f, out IntPtr c);
  [DllImport("advapi32.dll")] public static extern void CredFree(IntPtr c);
  public static string[] Get(string t) { IntPtr p; if (!CredRead(t, 1, 0, out p)) return null;
    var c = (CREDENTIAL)Marshal.PtrToStructure(p, typeof(CREDENTIAL));
    var pw = Marshal.PtrToStringUni(c.CredentialBlob, c.CredentialBlobSize / 2); CredFree(p); return new[]{ c.UserName, pw }; }
}
"@
$c = [CredRd]::Get($env:DSM_CRED_TARGET_NAME); if (-not $c) { exit 3 }
[Console]::Out.Write($c[0] + [char]10 + $c[1])`;
    let out;
    try {
      out = execFileSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", ps],
        { env: { ...process.env, DSM_CRED_TARGET_NAME: this.credentialTarget }, encoding: "utf8", windowsHide: true });
    } catch (e) {
      throw new Error(e.status === 3 ? `Credential "${this.credentialTarget}" isn't in Windows Credential Manager` : "Couldn't read the DSM credential");
    }
    const i = out.indexOf("\n");
    return { account: out.slice(0, i), passwd: out.slice(i + 1) };
  }

  #request(params, session) {
    const body = new URLSearchParams(Object.fromEntries(Object.entries(params).map(([k, v]) =>
      [k, typeof v === "string" ? v : JSON.stringify(v)])));
    if (session) body.set("_sid", session.sid);
    const headers = { "Content-Type": "application/x-www-form-urlencoded", "Content-Length": Buffer.byteLength(body.toString()) };
    if (session) { headers.Cookie = `id=${session.sid}`; if (session.token) headers["X-SYNO-TOKEN"] = session.token; }
    return new Promise((resolve, reject) => {
      const req = https.request({ host: this.host, port: this.port, servername: this.certName, path: "/webapi/entry.cgi",
        method: "POST", headers, timeout: 60_000 }, (res) => {
        let data = ""; res.setEncoding("utf8");
        res.on("data", (c) => (data += c));
        res.on("end", () => { try { resolve(JSON.parse(data)); } catch { reject(new Error(`DSM returned non-JSON (HTTP ${res.statusCode})`)); } });
      });
      req.on("timeout", () => req.destroy(new Error("DSM request timed out")));
      req.on("error", reject);
      req.end(body.toString());
    });
  }

  async #signIn() {
    if (this.signinBlocked) throw new Error(this.signinBlocked);
    const { account, passwd } = this.#readCredential();
    const r = await this.#request({ api: "SYNO.API.Auth", version: "6", method: "login", account, passwd,
      session: "webui", format: "sid", enable_syno_token: "yes" });
    if (!r.success) {
      const code = r.error?.code;
      this.signinBlocked = `DSM sign-in failed: code ${code} (${SIGNIN_ERRORS[code] ?? "unknown"}). Not retrying, to stay clear of Auto Block. Fix it, then restart the app.`;
      throw new Error(this.signinBlocked);
    }
    this.session = { sid: r.data.sid, token: r.data.synotoken };
  }

  #touch() {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.signOut().catch(() => {}), this.idleMs);
    this.idleTimer.unref();
  }

  // One read call. Returns DSM's { success, data | error }.
  async call(api, version, method, params = {}) {
    if (!READ_METHOD.test(method)) throw new Error(`Refusing non-read method "${method}" on ${api}`);
    if (!this.session) await this.#signIn();
    this.#touch();
    let r = await this.#request({ api, version: String(version), method, ...params }, this.session);
    if (!r.success && [106, 107, 119].includes(r.error?.code)) {   // session timed out or invalid: sign in once more
      this.session = null; await this.#signIn();
      r = await this.#request({ api, version: String(version), method, ...params }, this.session);
    }
    return r;
  }

  async signOut() {
    clearTimeout(this.idleTimer);
    if (!this.session) return;
    const s = this.session; this.session = null;
    await this.#request({ api: "SYNO.API.Auth", version: "6", method: "logout", session: "webui" }, s).catch(() => {});
  }

  get status() { return this.signinBlocked ? "blocked" : this.session ? "signed in" : "idle"; }
}
