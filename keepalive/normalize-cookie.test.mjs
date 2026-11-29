import test from "node:test";
import assert from "node:assert/strict";
import { normalizeCookie } from "./clink-worker.mjs";

const JWT = "Em9xR4:header.payload.sig";

test("新站点：整段 Cookie 优先取 user_token", () => {
  const raw = `a=1; operationToken=OLD_TOKEN; user_token=${JWT}; x-token=${JWT}; b=2`;
  assert.equal(normalizeCookie(raw), "operationToken=" + JWT);
});

test("只有 x-token 时也能取到", () => {
  assert.equal(normalizeCookie(`a=1; x-token=${JWT}`), "operationToken=" + JWT);
});

test("旧格式：operationToken 原样保留", () => {
  assert.equal(normalizeCookie(`operationToken=${JWT}; other=1`), "operationToken=" + JWT);
});

test("裸 token / 不带名字的 token", () => {
  assert.equal(normalizeCookie(JWT), "operationToken=" + JWT);
  assert.equal(normalizeCookie("abc.def"), "operationToken=abc.def");
});

test("空值", () => {
  assert.equal(normalizeCookie(""), "");
});
