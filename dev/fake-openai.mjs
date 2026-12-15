// A stand-in for the OpenAI endpoints SynoloGPT uses (models, and streamed responses), for the tests
// and for trying the page without a ChatGPT plan. Questions mentioning "drive" get a storage_health
// call first; everything else is answered straight away.
//   node dev/fake-openai.mjs [port]   runs it on its own (default 18455)
import http from "node:http";
import { pathToFileURL } from "node:url";

export function startFakeOpenAI(port = 0) {
  const requests = [];
  let n = 0;
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const url = new URL(req.url, "http://x");
      if (url.pathname.endsWith("/models")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ models: [{ slug: "model-big", display_name: "Big" }, { slug: "model-small", display_name: "Small" }, { slug: "hidden", visibility: "hide" }] }));
      }
      if (!url.pathname.endsWith("/responses")) { res.writeHead(404); return res.end(); }
      const r = JSON.parse(body);
      requests.push(r);
      const last = r.input.at(-1);
      const question = [...r.input].reverse().find((i) => i.role === "user")?.content ?? "";
      const id = ++n;
      const reasoning = { type: "reasoning", id: `rs_${id}`, summary: [], encrypted_content: "opaque" };
      let output, deltas = [];
      if (last.type !== "function_call_output" && /drive/i.test(question)) {
        output = [reasoning, { type: "function_call", id: `fc_${id}`, call_id: `call_${id}`, name: "storage_health", arguments: "{}" }];
      } else {
        const text = last.type === "function_call_output" ? `Both drives look healthy (model ${r.model}).` : `You asked: ${question} (model ${r.model})`;
        deltas = text.match(/.{1,8}/g);
        output = [reasoning, { type: "message", id: `msg_${id}`, role: "assistant", content: [{ type: "output_text", text }] }];
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      for (const d of deltas) res.write(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: d })}\n\n`);
      res.end(`data: ${JSON.stringify({ type: "response.completed", response: { output, usage: {} } })}\n\n`);
    });
  });
  return new Promise((resolve) => server.listen(port, "127.0.0.1", () =>
    resolve({ url: `http://127.0.0.1:${server.address().port}/v1`, requests, close: () => new Promise((r) => server.close(r)) })));
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { url } = await startFakeOpenAI(Number(process.argv[2] || 18455));
  console.log(`Fake OpenAI at ${url}`);
}
