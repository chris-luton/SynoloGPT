// DSM client for the browser: runs the read-only tools with the DSM session of whoever has the
// app open. No password is stored anywhere; DSM's own sign-in (cookie + SynoToken) is reused.

const READ_METHOD = /^(get|list|load|info|load_info|status|query|get_[a-z_]+|list_[a-z_]+|[a-z]+_get)$/;

let tokenPromise = null;
export function synoToken() {
  if (!tokenPromise) tokenPromise = (async () => {
    try {   // Opened inside DSM: the desktop already knows the token.
      const t = window.top?.SYNO?.SDS?.Session?.SynoToken;
      if (t) return t;
    } catch { /* not same-origin */ }
    try {
      const r = await fetch("/webman/login.cgi", { credentials: "same-origin", cache: "no-store" });
      const j = await r.json();
      if (j?.SynoToken) return j.SynoToken;
    } catch { /* fall through */ }
    return "";
  })();
  return tokenPromise;
}
export function forgetToken() { tokenPromise = null; }

export class BrowserDsm {
  async call(api, version, method, params = {}) {
    if (!READ_METHOD.test(method)) throw new Error(`Refusing non-read method "${method}" on ${api}`);
    const body = new URLSearchParams({ api, version: String(version), method });
    for (const [k, v] of Object.entries(params)) body.set(k, typeof v === "string" ? v : JSON.stringify(v));
    const token = await synoToken();
    const r = await fetch("/webapi/entry.cgi", {
      method: "POST", credentials: "same-origin", cache: "no-store",
      headers: { "Content-Type": "application/x-www-form-urlencoded", ...(token ? { "X-SYNO-TOKEN": token } : {}) },
      body,
    });
    if (!r.ok) return { success: false, error: { code: `HTTP ${r.status}` } };
    return r.json();
  }
}
