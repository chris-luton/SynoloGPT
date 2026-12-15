import { test } from "node:test";
import assert from "node:assert/strict";
import { redact, redactText, fit, runTool, toolSchemas } from "../lib/tools.mjs";
import { Dsm } from "../dev/fake-dsm.mjs";

test("redact keeps a password policy's settings but not secrets", () => {
  const out = redact({ password_policy: { min_length: 8, strong_password_enable: true, note: "x" }, passwd: "hunter2", api_key: 12345, sid: "abc", enable_password: false, name: "ok" });
  assert.deepEqual(out, { password_policy: { min_length: 8, strong_password_enable: true, note: "<redacted>" }, passwd: "<redacted>", api_key: "<redacted>", sid: "<redacted>", enable_password: false, name: "ok" });
});

test("redact looks inside lists and nested objects", () => {
  assert.deepEqual(redact({ tokens: ["a", "b"], ddns: [{ hostname: "h", passwd: "p" }] }), { tokens: ["<redacted>", "<redacted>"], ddns: [{ hostname: "h", passwd: "<redacted>" }] });
});

test("redactText removes secrets written inside text", () => {
  const cases = [
    ["curl -u admin:hunter2 https://x", "curl -u admin:<redacted> https://x"],
    ["rsync -u host:/backup /dst", "rsync -u host:/backup /dst"],
    ["wget https://bob:s3cret@example.com/f", "wget https://bob:<redacted>@example.com/f"],
    ["mysqldump --password=abc db", "mysqldump --password=<redacted> db"],
    ["tool --api-key XYZ123 run", "tool --api-key <redacted> run"],
    ["export DB_PASSWORD='a b c'", "export DB_PASSWORD=<redacted>"],
    ["curl -H 'Authorization: Bearer abcdefghijkl' x", "curl -H 'Authorization: <redacted> x"],
    ["token: eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijkl", "token: <redacted>"],
    ["key sk-abcdefghijklmnopqrstuv end", "key <redacted> end"],
    ["Disk 2 temperature is 41 C", "Disk 2 temperature is 41 C"],
  ];
  for (const [input, want] of cases) assert.equal(redactText(input), want, input);
});

test("fit shortens the longest lists instead of cutting the JSON", () => {
  const obj = { title: "t", entries: Array.from({ length: 500 }, (_, i) => ({ i, text: "x".repeat(50) })), small: [1, 2] };
  const s = fit(obj, 4000);
  assert.ok(s.length <= 4000, `length ${s.length}`);
  const back = JSON.parse(s);   // still valid JSON
  assert.equal(back.title, "t");
  assert.deepEqual(back.small, [1, 2]);
  assert.match(back.entries.at(-1), /^\[\d+ more not shown\]$/);
  assert.equal(Number(back.entries.at(-1).match(/\d+/)[0]) + back.entries.length - 1, 500);
});

test("fit leaves small results alone", () => {
  assert.equal(fit({ a: [1, 2, 3] }), '{"a":[1,2,3]}');
});

test("drive_smart finds a drive by id or name, whatever the device naming", async () => {
  const dsm = new Dsm();
  for (const drive of ["sata2", "Drive 2", "/dev/sata2"]) {
    const out = JSON.parse(await runTool(dsm, "drive_smart", JSON.stringify({ drive })));
    assert.equal(out.device, "/dev/sata2", drive);
    assert.equal(out.attributes[0].name, "Reallocated_Sector_Ct");
  }
  assert.ok(dsm.calls.some((c) => c.method === "get_smart_info" && c.params.device === "/dev/sata2"));
  const missing = JSON.parse(await runTool(dsm, "drive_smart", '{"drive":"Drive 9"}'));
  assert.match(missing.error, /no drive/);
  assert.equal(missing.drives.length, 2);
});

test("a failed DSM query shows up as an error, not as a setting that's off", async () => {
  const out = JSON.parse(await runTool(new Dsm(), "file_services", "{}"));
  assert.match(out.smb.error, /DSM error 103/);
  assert.match(out.ssh.error, /DSM error 103/);
  const users = JSON.parse(await runTool(new Dsm(), "users_and_groups", "{}"));
  assert.match(users.users.error, /DSM error 103/);
});

test("tool schemas are strict and every parameter is required", () => {
  for (const s of toolSchemas()) {
    assert.equal(s.strict, true);
    assert.deepEqual(s.parameters.required, Object.keys(s.parameters.properties));
  }
});
