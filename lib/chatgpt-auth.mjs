// Sign in with ChatGPT (plan usage): sign-in, token storage, refresh, sign-out.
// Follows https://developers.openai.com/siwc/token-sharing-open-source. Tokens are never logged.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

export const ISSUER = "https://auth.openai.com";
const AUTHORIZE = `${ISSUER}/api/accounts/authorize`;
const TOKEN = `${ISSUER}/api/accounts/oauth/token`;
const REVOKE = `${ISSUER}/api/accounts/oauth/revoke`;
const JWKS = `${ISSUER}/.well-known/jwks.json`;
export const RESOURCE = "https://api.openai.com/v1";
const SCOPES = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";
const APP_NAME = "SynoloGPT";

const b64url = (buf) => Buffer.from(buf).toString("base64url");
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return null; } };

export class ChatGptAuth {
  constructor({ dir = process.env.SYNOLOGPT_DATA_DIR || path.join(process.env.LOCALAPPDATA || process.env.HOME || ".", "synologpt") } = {}) {
    this.dir = dir;
    this.hostFile = path.join(dir, "host.json");
    this.credFile = path.join(dir, "credential.json");
    this.cred = readJson(this.credFile);
    this.pending = new Map();      // state -> { verifier, nonce, redirectUri, firstTime }
    this.refreshing = null;        // one refresh at a time (refresh tokens rotate)
  }

  #write(file, obj) {
    fs.mkdirSync(this.dir, { recursive: true });
    const tmp = file + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file);
    if (process.platform === "win32") {
      try { execFileSync("icacls", [file, "/inheritance:r", "/grant:r", `${process.env.USERNAME}:F`], { stdio: "ignore" }); } catch {}
    }
  }
  #hostId() {
    let h = readJson(this.hostFile);
    if (!h?.ext_agent_host_id) { h = { ext_agent_host_id: `urn:uuid:${crypto.randomUUID()}`, created: new Date().toISOString() }; this.#write(this.hostFile, h); }
    return h.ext_agent_host_id;
  }
  async #post(url, params) {
    const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" }, body: new URLSearchParams(params) });
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch {}
    return { status: r.status, json };
  }

  get status() {
    if (!this.cred?.refresh_token) return { signedIn: false };
    const scopes = (this.cred.scope ?? "").split(/\s+/);
    return { signedIn: true, email: this.cred.email, planUsage: scopes.includes("chatgpt.tokens.use.direct") };
  }

  // Step 1 of sign-in: returns the URL to open in the browser.
  startSignIn(redirectUri) {
    const verifier = b64url(crypto.randomBytes(32));
    const state = b64url(crypto.randomBytes(16));
    const nonce = b64url(crypto.randomBytes(16));
    const clientId = this.cred?.client_id ?? readJson(this.credFile + ".client")?.client_id;
    const firstTime = !clientId;
    const q = new URLSearchParams({
      client_id: firstTime ? "dynamic_agent_client" : clientId, ext_agent_host_id: this.#hostId(), response_type: "code",
      redirect_uri: redirectUri, scope: SCOPES, resource: RESOURCE, state, nonce,
      code_challenge: b64url(crypto.createHash("sha256").update(verifier).digest()), code_challenge_method: "S256",
    });
    if (firstTime) q.set("agent_name_hint", APP_NAME);
    this.pending.set(state, { verifier, nonce, redirectUri, clientId, created: Date.now() });
    for (const [s, p] of this.pending) if (Date.now() - p.created > 15 * 60_000) this.pending.delete(s);
    return `${AUTHORIZE}?${q}`;
  }

  // Step 2: the browser comes back to the callback with these query parameters.
  async finishSignIn(params) {
    const p = this.pending.get(params.state);
    if (!p) throw new Error("This sign-in link has expired or was already used. Start again.");
    this.pending.delete(params.state);
    if (params.error) throw new Error(`Sign-in didn't complete: ${params.error}`);
    if (p.clientId && params.client_id && params.client_id !== p.clientId) throw new Error("Sign-in returned a different app registration than expected.");
    const clientId = params.client_id || p.clientId;
    if (!clientId) throw new Error("Sign-in didn't return an app registration.");
    const tok = await this.#post(TOKEN, { grant_type: "authorization_code", client_id: clientId, code: params.code,
      code_verifier: p.verifier, redirect_uri: p.redirectUri, resource: RESOURCE });
    if (tok.status !== 200 || !tok.json?.access_token) throw new Error(`Sign-in code exchange failed (HTTP ${tok.status}: ${tok.json?.error ?? "unknown"})`);
    const claims = await this.#verifyIdToken(tok.json.id_token, clientId, p.nonce);
    const t = tok.json;
    this.cred = { issuer: ISSUER, subject: claims.sub, email: claims.email, client_id: clientId, ext_agent_host_id: this.#hostId(),
      token_type: t.token_type, scope: t.scope, id_token: t.id_token, access_token: t.access_token, refresh_token: t.refresh_token,
      expires_at: Date.now() + (t.expires_in ?? 3600) * 1000, saved_at: new Date().toISOString() };
    this.#write(this.credFile, this.cred);
    return this.status;
  }

  async #verifyIdToken(idToken, clientId, nonce) {
    const [h, p, s] = idToken.split(".");
    const header = JSON.parse(Buffer.from(h, "base64url"));
    const claims = JSON.parse(Buffer.from(p, "base64url"));
    const { keys } = await (await fetch(JWKS)).json();
    const jwk = keys.find((k) => k.kid === header.kid);
    if (!jwk) throw new Error("ID token signing key not found");
    const key = crypto.createPublicKey({ key: jwk, format: "jwk" });
    const data = Buffer.from(`${h}.${p}`), sig = Buffer.from(s, "base64url");
    const ok = header.alg === "RS256" ? crypto.verify("RSA-SHA256", data, key, sig)
             : header.alg === "ES256" ? crypto.verify("SHA256", data, { key, dsaEncoding: "ieee-p1363" }, sig) : false;
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!ok || claims.iss !== ISSUER || !aud.includes(clientId) || claims.nonce !== nonce || claims.exp * 1000 < Date.now())
      throw new Error("ID token failed verification");
    return claims;
  }

  // A current access token, refreshing it first if it's close to expiry.
  async accessToken({ force = false } = {}) {
    if (!this.cred?.refresh_token) throw new Error("Not signed in to ChatGPT");
    if (!force && this.cred.expires_at - Date.now() > 5 * 60_000) return this.cred.access_token;
    this.refreshing ??= (async () => {
      const r = await this.#post(TOKEN, { grant_type: "refresh_token", client_id: this.cred.client_id, refresh_token: this.cred.refresh_token, resource: RESOURCE });
      if (r.status !== 200 || !r.json?.access_token) {
        const code = r.json?.error;
        if (["invalid_grant", "invalid_refresh_token", "token_expired", "refresh_token_expired", "refresh_token_invalidated", "refresh_token_reused"].includes(code)) {
          this.#keepClientOnly();
          throw new Error("Your ChatGPT sign-in has ended. Sign in again.");
        }
        throw new Error(`Couldn't refresh the ChatGPT sign-in (HTTP ${r.status}${code ? `, ${code}` : ""})`);
      }
      Object.assign(this.cred, { access_token: r.json.access_token, refresh_token: r.json.refresh_token ?? this.cred.refresh_token,
        scope: r.json.scope ?? this.cred.scope, expires_at: Date.now() + (r.json.expires_in ?? 3600) * 1000, saved_at: new Date().toISOString() });
      this.#write(this.credFile, this.cred);
    })().finally(() => { this.refreshing = null; });
    await this.refreshing;
    return this.cred.access_token;
  }

  // Forget the tokens but keep the app registration, so the next sign-in reuses it.
  #keepClientOnly() {
    const clientId = this.cred?.client_id;
    this.cred = null;
    fs.rmSync(this.credFile, { force: true });
    if (clientId) this.#write(this.credFile + ".client", { client_id: clientId });
  }

  async signOut() {
    if (!this.cred) return;
    await this.#post(REVOKE, { token: this.cred.refresh_token, token_type_hint: "refresh_token", client_id: this.cred.client_id }).catch(() => {});
    this.#keepClientOnly();
  }
}
