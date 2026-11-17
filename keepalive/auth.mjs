/**
 * 管理员鉴权：scrypt 口令 + HMAC 签名会话 + 登录限流
 * 存储：web/data/auth.json（0600）
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };
const COOKIE = "ka_sess";
const TTL_MS = 7 * 24 * 3600 * 1000;

export function createAuth(storePath) {
  let store = null;
  try { store = JSON.parse(fs.readFileSync(storePath, "utf8")); } catch { store = null; }

  function save() {
    fs.mkdirSync(path.dirname(storePath), { recursive: true });
    fs.writeFileSync(storePath, JSON.stringify(store, null, 2), { mode: 0o600 });
  }

  function hash(password, salt) {
    const s = salt || crypto.randomBytes(16).toString("hex");
    const h = crypto.scryptSync(String(password), Buffer.from(s, "hex"), SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p }).toString("hex");
    return { salt: s, hash: h };
  }

  function verify(password, rec) {
    if (!rec) return false;
    const h = crypto.scryptSync(String(password), Buffer.from(rec.salt, "hex"), SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });
    const expected = Buffer.from(rec.hash, "hex");
    return h.length === expected.length && crypto.timingSafeEqual(h, expected);
  }

  function setPassword(password) {
    if (!password || String(password).length < 8) throw new Error("口令至少 8 位");
    const rec = hash(password);
    store = store || { user: "admin", secret: crypto.randomBytes(32).toString("hex"), createdAt: Date.now() };
    store.user = store.user || "admin";
    store.secret = store.secret || crypto.randomBytes(32).toString("hex");
    store.salt = rec.salt;
    store.hash = rec.hash;
    store.updatedAt = Date.now();
    save();
    return store;
  }

  function sign(payloadB64) {
    return crypto.createHmac("sha256", Buffer.from(store.secret, "hex")).update(payloadB64).digest("base64url");
  }

  function issue(user = store?.user || "admin") {
    const b64 = Buffer.from(JSON.stringify({ u: user, exp: Date.now() + TTL_MS })).toString("base64url");
    return b64 + "." + sign(b64);
  }

  function verifyToken(token) {
    if (!store || !token) return null;
    const i = token.lastIndexOf(".");
    if (i < 1) return null;
    const b64 = token.slice(0, i), sig = token.slice(i + 1);
    const want = sign(b64);
    const a = Buffer.from(sig), b = Buffer.from(want);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    try {
      const p = JSON.parse(Buffer.from(b64, "base64url").toString("utf8"));
      if (!p.exp || p.exp < Date.now()) return null;
      return { user: p.u };
    } catch { return null; }
  }

  // 登录限流：每 IP 5 次失败 → 锁 5 分钟
  const attempts = new Map();
  function rateCheck(ip) {
    const now = Date.now();
    const rec = attempts.get(ip);
    if (rec && rec.lockUntil > now) return { ok: false, retryAfter: Math.ceil((rec.lockUntil - now) / 1000) };
    return { ok: true };
  }
  function rateFail(ip) {
    const now = Date.now();
    const rec = attempts.get(ip) || { count: 0, lockUntil: 0, firstAt: now };
    if (now - rec.firstAt > 5 * 60 * 1000) { rec.count = 0; rec.firstAt = now; }
    rec.count++;
    if (rec.count >= 5) rec.lockUntil = now + 5 * 60 * 1000;
    attempts.set(ip, rec);
    return Math.max(0, 5 - rec.count);
  }
  function rateReset(ip) { attempts.delete(ip); }

  return {
    cookieName: COOKIE,
    ttlMs: TTL_MS,
    get configured() { return !!(store && store.hash); },
    get user() { return store?.user || "admin"; },
    setPassword,
    checkPassword: (pw) => verify(pw, store),
    issue,
    verifyToken,
    rateCheck,
    rateFail,
    rateReset,
  };
}

export function parseCookies(header = "") {
  const out = {};
  for (const part of String(header).split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export function sessionCookie(name, token, ttlMs, secure = false) {
  return name + "=" + token + "; Path=/; HttpOnly; SameSite=Lax; Max-Age=" + Math.floor(ttlMs / 1000) + (secure ? "; Secure" : "");
}
export function clearCookie(name) {
  return name + "=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0";
}
