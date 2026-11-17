/**
 * TeleAgent 云电脑多账号保活 Web 服务
 * 纯 node:http，无额外框架；静态页 + JSON API
 *
 * 用法：node web/server.mjs [--port 8787] [--host 127.0.0.1]
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { KeepAliveWorker, fetchConnectUrl } from "../clink-worker.mjs";
import { createAuth, parseCookies, sessionCookie, clearCookie } from "../auth.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const arg = (n, d) => { const i = argv.indexOf("--" + n); return i >= 0 ? argv[i + 1] : d; };
const PORT = Number(arg("port", "8787"));
const HOST = arg("host", "127.0.0.1");
const DATA = path.join(__dirname, "data", "accounts.json");
const PUBLIC = path.join(__dirname, "public");
const auth = createAuth(path.join(__dirname, "data", "auth.json"));
const PASSWORD_ARG = arg("password", "");

fs.mkdirSync(path.dirname(DATA), { recursive: true });

/** @type {{id:string,name:string,cookie:string,moveSec:number,enabled:boolean}[]} */
let accounts = [];
try { accounts = JSON.parse(fs.readFileSync(DATA, "utf8")); } catch { accounts = []; }

const workers = new Map();

function save() {
  fs.writeFileSync(DATA, JSON.stringify(accounts, null, 2), { mode: 0o600 });
}

function getWorker(acc) {
  let w = workers.get(acc.id);
  if (!w) {
    w = new KeepAliveWorker({
      id: acc.id, name: acc.name, cookie: acc.cookie,
      moveSec: acc.moveSec, kickWaitSec: acc.kickWaitSec ?? 1800,
    });
    w.on("log", (line) => process.stdout.write("[" + acc.name + "] " + line + "\n"));
    workers.set(acc.id, w);
  }
  return w;
}

function maskCookie(c) {
  const s = String(c || "");
  const i = s.indexOf("operationToken=");
  const v = i >= 0 ? s.slice(i + "operationToken=".length) : s;
  return v.length > 18 ? "operationToken=" + v.slice(0, 10) + "…" + v.slice(-6) : s;
}

function snapshotAll() {
  return accounts.map((a) => {
    const w = workers.get(a.id);
    const snap = w ? w.snapshot() : {
      id: a.id, name: a.name, state: "stopped", instanceStatus: null, desktopId: null,
      sentCount: 0, ackCount: 0, reconnects: 0, uptimeSec: 0, channels: {}, logs: [],
      lastError: "", moveSec: a.moveSec,
    };
    return { ...snap, name: a.name, enabled: a.enabled, cookie: maskCookie(a.cookie), moveSec: a.moveSec, kickWaitSec: a.kickWaitSec ?? 1800 };
  });
}

function sendFile(res, file) {
  if (!fs.existsSync(file)) return json(res, 404, { error: "not found" });
  res.writeHead(200, {
    "Content-Type": MIME[path.extname(file)] || "application/octet-stream",
    "Cache-Control": "no-store, must-revalidate", Pragma: "no-cache", Expires: "0",
  });
  fs.createReadStream(file).pipe(res);
}

function json(res, code, body) {
  const b = JSON.stringify(body);
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(b);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let d = "";
    req.on("data", (c) => { d += c; if (d.length > 1e6) req.destroy(); });
    req.on("end", () => { try { resolve(d ? JSON.parse(d) : {}); } catch (e) { reject(e); } });
    req.on("error", reject);
  });
}

const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".ico": "image/x-icon" };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://" + (req.headers.host || "localhost"));
  const p = url.pathname;

  try {
    const cookies = parseCookies(req.headers.cookie || "");
    const sess = auth.verifyToken(cookies[auth.cookieName]);
    const authed = !!sess;
    const ip = req.socket.remoteAddress || "";
    const loopback = /^(::1|127\.|::ffff:127\.)/.test(ip);

    // 非 GET 请求来源校验（防 CSRF）
    if (req.method !== "GET" && req.method !== "HEAD" && req.headers.origin) {
      let same = false;
      try { same = new URL(req.headers.origin).host === (req.headers.host || ""); } catch {}
      if (!same) return json(res, 403, { error: "bad origin" });
    }

    if (p === "/login") return sendFile(res, path.join(PUBLIC, "login.html"));

    if (p === "/api/auth/me") return json(res, 200, { configured: auth.configured, authed, user: authed ? sess.user : null });

    if (p === "/api/auth/setup" && req.method === "POST") {
      if (auth.configured) return json(res, 400, { error: "已初始化" });
      if (!loopback) return json(res, 403, { error: "只能在服务器本机完成初始化" });
      const b = await readBody(req);
      try { auth.setPassword(b.password); } catch (e) { return json(res, 400, { error: e.message }); }
      res.setHeader("Set-Cookie", sessionCookie(auth.cookieName, auth.issue(), auth.ttlMs));
      return json(res, 200, { ok: true });
    }

    if (p === "/api/auth/login" && req.method === "POST") {
      const rc = auth.rateCheck(ip);
      if (!rc.ok) return json(res, 429, { error: "尝试过于频繁，请稍后再试", retryAfter: rc.retryAfter });
      const b = await readBody(req);
      if (!auth.configured) return json(res, 400, { error: "尚未初始化口令", needsSetup: true });
      if (!auth.checkPassword(b.password)) {
        const left = auth.rateFail(ip);
        return json(res, 401, { error: "口令错误", remaining: left });
      }
      auth.rateReset(ip);
      res.setHeader("Set-Cookie", sessionCookie(auth.cookieName, auth.issue(), auth.ttlMs));
      return json(res, 200, { ok: true });
    }

    if (p === "/api/auth/logout" && req.method === "POST") {
      res.setHeader("Set-Cookie", clearCookie(auth.cookieName));
      return json(res, 200, { ok: true });
    }

    if (p === "/api/auth/password" && req.method === "POST") {
      if (!authed) return json(res, 401, { error: "未登录" });
      const b = await readBody(req);
      if (!auth.checkPassword(b.old)) return json(res, 401, { error: "原口令不正确" });
      try { auth.setPassword(b.next); } catch (e) { return json(res, 400, { error: e.message }); }
      res.setHeader("Set-Cookie", sessionCookie(auth.cookieName, auth.issue(), auth.ttlMs));
      return json(res, 200, { ok: true });
    }

    if (p.startsWith("/api/")) {
      if (!authed) return json(res, 401, { error: "unauthorized" });
      // GET /api/accounts
      if (p === "/api/accounts" && req.method === "GET") return json(res, 200, { accounts: snapshotAll() });

      // POST /api/accounts
      if (p === "/api/accounts" && req.method === "POST") {
        const b = await readBody(req);
        if (!b.cookie) return json(res, 400, { error: "cookie 必填" });
        const acc = {
          id: crypto.randomUUID(),
          name: (b.name || "").trim() || "账号" + (accounts.length + 1),
          cookie: String(b.cookie).trim(),
          moveSec: Math.max(5, Number(b.moveSec) || 30),
          kickWaitSec: Math.max(0, Number(b.kickWaitSec) >= 0 && b.kickWaitSec !== undefined ? Number(b.kickWaitSec) : 1800),
          enabled: b.enabled !== false,
        };
        accounts.push(acc); save();
        if (acc.enabled) await getWorker(acc).start();
        return json(res, 200, { ok: true, id: acc.id });
      }

      const m = p.match(/^\/api\/accounts\/([^/]+)(?:\/(start|stop|check|reconnect|desktop))?$/);
      if (m) {
        const acc = accounts.find((a) => a.id === m[1]);
        if (!acc) return json(res, 404, { error: "账号不存在" });
        const action = m[2];

        if (req.method === "DELETE" && !action) {
          const w = workers.get(acc.id); if (w) { w.stop(); workers.delete(acc.id); }
          accounts = accounts.filter((a) => a.id !== acc.id); save();
          return json(res, 200, { ok: true });
        }
        if (req.method === "PATCH" && !action) {
          const b = await readBody(req);
          if (b.name !== undefined) acc.name = String(b.name).trim() || acc.name;
          if (b.moveSec !== undefined) acc.moveSec = Math.max(5, Number(b.moveSec) || acc.moveSec);
          if (b.kickWaitSec !== undefined) {
            acc.kickWaitSec = Math.max(0, Number(b.kickWaitSec));
            const w = workers.get(acc.id);
            if (w) w.kickWaitMs = acc.kickWaitSec * 1000;
          }
          if (b.cookie) { acc.cookie = String(b.cookie).trim(); const w = workers.get(acc.id); if (w) { w.cookie = acc.cookie; } }
          if (b.enabled !== undefined) acc.enabled = !!b.enabled;
          save();
          if (acc.enabled && !workers.get(acc.id)) await getWorker(acc).start();
          return json(res, 200, { ok: true });
        }
        if (action === "start") {
          acc.enabled = true; save();
          await getWorker(acc).start();
          return json(res, 200, { ok: true });
        }
        if (action === "stop") {
          acc.enabled = false; save();
          const w = workers.get(acc.id); if (w) w.stop();
          return json(res, 200, { ok: true });
        }
        if (action === "desktop") {
          try {
            const r = await fetchConnectUrl(acc.cookie);
            return json(res, 200, { ok: true, url: r.url, previewUrl: r.previewUrl, status: r.status });
          } catch (e) {
            return json(res, 502, { ok: false, error: e.message });
          }
        }
        if (action === "reconnect") {
          const w = getWorker(acc);
          acc.enabled = true; save();
          await w.reconnectNow();
          return json(res, 200, { ok: true });
        }
        if (action === "check") {
          const w = getWorker(acc);
          const inst = await w.checkInstance();
          return json(res, 200, { ok: true, instance: inst });
        }
      }
      return json(res, 404, { error: "not found" });
    }

    if (!authed && (p === "/" || p === "/index.html")) {
      res.writeHead(302, { Location: "/login" });
      return res.end();
    }

    // 静态文件
    let file = p === "/" ? "/index.html" : p;
    const full = path.join(PUBLIC, path.normalize(file).replace(/^([.\/\\])+/, ""));
    if (!full.startsWith(PUBLIC)) return json(res, 403, { error: "forbidden" });
    if (!fs.existsSync(full)) return json(res, 404, { error: "not found" });
    res.writeHead(200, {
      "Content-Type": MIME[path.extname(full)] || "application/octet-stream",
      "Cache-Control": "no-store, must-revalidate",
      "Pragma": "no-cache",
      "Expires": "0",
    });
    fs.createReadStream(full).pipe(res);
  } catch (e) {
    json(res, 500, { error: e.message });
  }
});

server.listen(PORT, HOST, async () => {
  if (!auth.configured) {
    if (PASSWORD_ARG) { auth.setPassword(PASSWORD_ARG); console.log("已设置管理员口令（来自 --password）"); }
    else console.log("⚠ 尚未设置管理员口令：请在本机打开 http://127.0.0.1:" + PORT + "/login 完成初始化，或启动时加 --password");
  }
  if (HOST !== "127.0.0.1" && HOST !== "localhost" && !auth.configured) {
    console.log("⚠ 正在监听 " + HOST + " 但还没有口令，初始化只允许本机操作，请先在服务器本机设置");
  }
  console.log("保活控制台: http://" + HOST + ":" + PORT);
  for (const a of accounts) {
    if (a.enabled) { console.log("自动启动:", a.name); getWorker(a).start(); }
  }
});

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => { for (const w of workers.values()) w.stop(); process.exit(0); });
}
