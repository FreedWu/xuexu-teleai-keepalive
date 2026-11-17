/**
 * CLINK 保活 CLI（单账号）—— 薄封装，核心在 clink-worker.mjs
 * 用法：node clink-keepalive.mjs --cookie "operationToken=..." --move 30
 */
import { KeepAliveWorker } from "./clink-worker.mjs";
import fs from "node:fs";

const argv = process.argv.slice(2);
const arg = (n, d) => { const i = argv.indexOf("--" + n); return i >= 0 ? argv[i + 1] : d; };

const cookie = arg("cookie");
if (!cookie) { console.error('需要 --cookie "operationToken=Em9xR4:..."'); process.exit(1); }
const logFile = arg("log", "");
const moveSec = Number(arg("move", "30"));
const kickWaitSec = Number(arg("kick-wait", "1800"));
const duration = Number(arg("duration", "0"));

const w = new KeepAliveWorker({ id: "cli", name: "cli", cookie, moveSec, kickWaitSec, verbose: true });
w.on("log", (line) => {
  console.log(line);
  if (logFile) { try { fs.appendFileSync(logFile, line + "\n"); } catch {} }
});

await w.start();
console.log("[cli] 已启动；Ctrl+C 退出");

if (duration > 0) setTimeout(() => { w.stop(); process.exit(0); }, duration * 1000);
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => { w.stop(); process.exit(0); });
