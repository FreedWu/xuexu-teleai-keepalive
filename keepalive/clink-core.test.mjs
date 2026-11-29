import test from "node:test";
import assert from "node:assert/strict";
import { displayInit } from "./clink-core.mjs";

// 对照官方 main.5fd024.js 的 jn.to_buffer()：14 字节，多一个字节 agent 就会解析错位
test("DISPLAY_INIT 载荷是 14 字节 SpiceMsgcDisplayInit", () => {
  const b = displayInit();
  assert.equal(b.length, 14);
  assert.equal(b[0], 1);                          // pixmap_cache_id
  assert.equal(b.readBigUInt64LE(1), 10485760n);  // pixmap_cache_size
  assert.equal(b[9], 0);                          // glz_dictionary_id
  assert.equal(b.readUInt32LE(10), 0);            // glz_dictionary_window_size
});
