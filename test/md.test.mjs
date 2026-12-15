import { test } from "node:test";
import assert from "node:assert/strict";
import { md } from "../nas/ui/js/md.js";

test("md escapes HTML everywhere", () => {
  const out = md("<img src=x onerror=alert(1)>\n\n| a | b |\n|---|---|\n| <b>x</b> | `<i>` |\n\n- <script>");
  assert.doesNotMatch(out, /<img|<script|<b>x|<i>/);
  assert.match(out, /&lt;img/);
});

test("md only links http and https addresses", () => {
  assert.match(md("[ok](https://example.com)"), /<a href="https:\/\/example.com"/);
  assert.doesNotMatch(md("[bad](javascript:alert(1))"), /<a /);
});

test("md formats tables, lists and headings", () => {
  const out = md("## Drives\n\n| Drive | Temp |\n|---|---|\n| 1 | 34 °C |\n\n1. one\n2. two");
  assert.match(out, /<h3>Drives<\/h3>/);
  assert.match(out, /<th>Drive<\/th>/);
  assert.match(out, /<td>34 °C<\/td>/);
  assert.match(out, /<ol><li>one<\/li><li>two<\/li><\/ol>/);
});
