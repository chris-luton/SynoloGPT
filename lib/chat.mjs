// One assistant turn against the Responses API, with the read-only DSM tools.
//
// Rules from OpenAI's plan-usage docs: every request has store:false and stream:true, the whole
// conversation is sent each time (no previous_response_id), instructions go in "instructions",
// and only function tools are used.

import { toolSchemas } from "./tools.mjs";

// SYNOLOGPT_API_BASE exists for the tests (a local stand-in for OpenAI); the package never sets it.
const API = process.env.SYNOLOGPT_API_BASE || "https://api.openai.com/v1";
const MAX_ROUNDS = 12;
// Tool output from earlier questions is shortened to this many characters; the current and previous
// question keep theirs in full. Keeps long chats from resending every old result.
const OLD_OUTPUT_CHARS = 1500;

export async function listModels(auth, retried = false) {
  const r = await fetch(`${API}/models`, { headers: { Authorization: `Bearer ${await auth.accessToken({ force: retried })}` } });
  if (r.status === 401 && !retried) return listModels(auth, true);
  const body = await r.json().catch(() => null);
  if (!r.ok) throw new Error(`Couldn't list models (HTTP ${r.status})`);
  return (body?.models ?? body?.data ?? []).filter((m) => !m.visibility || m.visibility === "list")
    .map((m) => ({ id: m.id ?? m.slug, name: m.display_name ?? m.id ?? m.slug }));
}

// Items the API returned, made safe to send back with store:false: unstored item ids are dropped,
// except on reasoning items, which carry their encrypted content.
function forHistory(item) {
  if (item.type === "reasoning") return item.encrypted_content ? item : null;
  const { id, ...rest } = item;
  return rest;
}

async function streamResponse(auth, body, onEvent, signal, retried = false) {
  const r = await fetch(`${API}/responses`, {
    method: "POST", signal,
    headers: { Authorization: `Bearer ${await auth.accessToken({ force: retried })}`, "Content-Type": "application/json", Accept: "text/event-stream" },
    body: JSON.stringify(body),
  });
  if (r.status === 401 && !retried) return streamResponse(auth, body, onEvent, signal, true);
  if (!r.ok) {
    const text = await r.text();
    let err; try { err = JSON.parse(text).error; } catch {}
    const e = new Error(friendlyError(err?.code, r.status, err?.message ?? text.slice(0, 300)));
    e.code = err?.code; e.status = r.status; e.param = err?.param;
    throw e;
  }
  let buf = "", final = null;
  const dec = new TextDecoder();
  for await (const chunk of r.body) {
    buf += dec.decode(chunk, { stream: true });
    let i;
    while ((i = buf.indexOf("\n\n")) >= 0) {
      const raw = buf.slice(0, i); buf = buf.slice(i + 2);
      const data = raw.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("");
      if (!data || data === "[DONE]") continue;
      let e; try { e = JSON.parse(data); } catch { continue; }
      if (e.type === "response.output_text.delta") onEvent({ type: "text", delta: e.delta });
      else if (e.type === "response.completed") final = { status: "completed", output: e.response.output ?? [], usage: e.response.usage };
      else if (e.type === "response.incomplete") final = { status: "incomplete", output: e.response.output ?? [], reason: e.response.incomplete_details?.reason };
      else if (e.type === "response.failed" || e.type === "error") {
        const err = e.response?.error ?? e.error ?? e;
        const ex = new Error(friendlyError(err.code, 0, err.message ?? "The model request failed"));
        ex.code = err.code; throw ex;
      }
    }
  }
  if (!final) throw new Error("The model's answer stopped before it finished. Try again.");
  return final;
}

function friendlyError(code, status, message) {
  const m = {
    subscription_sharing_usage_limit_exceeded: "You've reached your ChatGPT plan's usage limit for now. Check chatgpt.com/settings/usage, then try again later.",
    subscription_sharing_user_not_eligible: "This ChatGPT account isn't eligible to share its plan with apps.",
    subscription_sharing_usage_unavailable: "ChatGPT plan usage is temporarily unavailable. Try again in a minute.",
    subscription_sharing_user_unavailable: "ChatGPT plan usage is temporarily unavailable. Try again in a minute.",
    subscription_sharing_invalid_user: "Your ChatGPT sign-in is no longer valid. Sign in again.",
    subscription_sharing_unsupported_capability: `The model request used something plan usage doesn't support (${message}).`,
  };
  return m[code] ?? `Model request failed${status ? ` (HTTP ${status})` : ""}: ${message}`;
}

// Shortens tool output from before the last `keep` questions (in place).
export function shortenOldToolOutputs(history, keep = 2, max = OLD_OUTPUT_CHARS) {
  const asked = history.flatMap((h, i) => (h.role === "user" ? [i] : []));
  if (asked.length <= keep) return;
  const cutoff = asked[asked.length - keep];
  for (let i = 0; i < cutoff; i++) {
    const h = history[i];
    if (h.type === "function_call_output" && typeof h.output === "string" && h.output.length > max)
      history[i] = { ...h, output: `${h.output.slice(0, max)} ...[older result shortened; call the tool again for the full data]` };
  }
}

// history: the conversation so far, as Responses input items (updated in place).
// executeTools(calls) runs the model's tool calls and resolves to [{ call_id, output }]. In the package
// the browser runs them with the user's own DSM session (see nas/server-nas.mjs).
// signal (optional AbortSignal) stops the turn: the request to OpenAI is cancelled and runTurn throws.
export async function runTurn({ auth, model, instructions, history, userText, onEvent, executeTools, signal }) {
  history.push({ role: "user", content: userText });
  shortenOldToolOutputs(history);
  let includeReasoning = true;
  for (let round = 0; round < MAX_ROUNDS; round++) {
    signal?.throwIfAborted();
    const body = { model, instructions, input: history, tools: toolSchemas(), store: false, stream: true };
    if (includeReasoning) body.include = ["reasoning.encrypted_content"];
    let res;
    try { res = await streamResponse(auth, body, onEvent, signal); }
    catch (e) {
      // If replaying reasoning items or the include option isn't accepted, drop them once and retry.
      if (signal?.aborted) throw e;
      // (Typical messages: "Item with id 'rs_…' not found", "…encrypted_content…", an unknown "include" value.)
      if (includeReasoning && e.status === 400 && (e.param === "include" || /\brs_|reasoning|encrypted_content|\binclude\b/i.test(e.message))) {
        includeReasoning = false;
        for (let i = history.length - 1; i >= 0; i--) if (history[i].type === "reasoning") history.splice(i, 1);
        round--; continue;
      }
      throw e;
    }
    for (const item of res.output) { const h = forHistory(item); if (h && (includeReasoning || h.type !== "reasoning")) history.push(h); }
    const calls = res.output.filter((o) => o.type === "function_call");
    if (!calls.length) {
      if (res.status === "incomplete") onEvent({ type: "notice", text: `The answer was cut short (${res.reason ?? "incomplete"}).` });
      onEvent({ type: "done", usage: res.usage });
      return;
    }
    signal?.throwIfAborted();
    const outputs = await executeTools(calls.map((c) => ({ call_id: c.call_id, name: c.name, arguments: c.arguments })));
    const byId = new Map(outputs.map((o) => [o.call_id, o.output]));
    // (The service has already capped each output's size.)
    history.push(...calls.map((c) => ({ type: "function_call_output", call_id: c.call_id,
      output: typeof byId.get(c.call_id) === "string" ? byId.get(c.call_id) : '{"error":"no result for this tool call"}' })));
  }
  onEvent({ type: "notice", text: `Stopped after ${MAX_ROUNDS} rounds of tool use.` });
  onEvent({ type: "done" });
}
