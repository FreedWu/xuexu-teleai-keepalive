/**
 * 单账号保活 worker：账号凭据 → 实例连接 → CLINK 三通道 → 心跳 + 假鼠标
 * 供 CLI 与 Web 服务复用
 */
import { EventEmitter } from "node:events";
import { CtyunClient, randomDeviceCode } from "./ctyun-api.mjs";
import { ClinkChannel, loginInfo, displayInit, u8, u16, u32 } from "./clink-core.mjs";

const MAX_LOGS = 400;

export class KeepAliveWorker extends EventEmitter {
  constructor(opts) {
    super();
    this.id = opts.id;
    this.name = opts.name || opts.id;
    this.cookie = opts.cookie || "";
    this.moveSec = Number(opts.moveSec || 30);
    this.kickWaitMs = Math.max(0, Number(opts.kickWaitSec ?? 1800)) * 1000;  // 被踢后等待时长，默认 30 分钟
    this.nextRetryAt = 0;
    this.maxMoveSec = 15;
    this.verbose = !!opts.verbose;
    this.deviceCode = randomDeviceCode();

    this.state = "stopped";
    this.lastError = "";
    this.logs = [];
    this.startedAt = 0;
    this.reconnects = 0;

    this.instanceStatus = null;
    this.desktopId = null;
    this.sessionId = 0;
    this.mouseMode = 1;
    this.sentCount = 0;
    this.ackCount = 0;
    this.lastEventAt = 0;
    this.lastAllReadyAt = 0;

    this.main = null; this.display = null; this.inputs = null;
    this.mouseTimer = null;
    this.restartTimer = null;
    this.pendingChannel = new Set();
    this.stopped = true;
    this._seq = 0;
    this.common = null;
    this.info = null;
  }

  log(m) {
    const line = new Date().toISOString().slice(11, 23) + " " + m;
    this.logs.push(line);
    if (this.logs.length > MAX_LOGS) this.logs.splice(0, this.logs.length - MAX_LOGS);
    this.lastEventAt = Date.now();
    this.emit("log", line);
  }

  async start() {
    if (!this.stopped) return;
    this.stopped = false;
    this.state = "connecting";
    this.startedAt = Date.now();
    this.emit("change");
    await this.connect();
  }

  stop() {
    this.stopped = true;
    this.nextRetryAt = 0;
    this.state = "stopped";
    clearTimeout(this.restartTimer);
    clearInterval(this.mouseTimer);
    this.mouseTimer = null;
    for (const c of [this.main, this.display, this.inputs]) { try { c && c.close(); } catch {} }
    this.main = this.display = this.inputs = null;
    this.log("已停止");
    this.emit("change");
  }

  async connect() {
    try {
      this.log("[account] 获取连接凭据…");
      this.info = await fetchConn(this.cookie);
      const di = this.info.desktopInfo;
      this.desktopId = this.info.desktopId;
      this.instanceStatus = 100;
      this.common = {
        base: "wss://" + (di.clinkLvsOutHost || "deskmsgz.ctyun.cn:9011") + "/clinkProxy",
        desktopId: this.desktopId,
        host: di.internalIp, port: di.internalPort,
        ca: di.caCert, cert: di.clientCert, key: di.clientKey,
        servername: di.internalIp + ":" + di.internalPort,
        mouseMode: 1, connectionId: 0,
        log: (m) => this.log(m),
      };
      this.lastError = "";
      this.log("[account] desktopId=" + this.desktopId + " os=" + di.osName + " gw=" + this.common.base);
      if (this.stopped) return;
      this.build();
      this.main.connect();
      this.state = "connecting";
      this.emit("change");
    } catch (e) {
      this.lastError = e.message;
      this.log("[account] 连接失败: " + e.message);
      const kicked = /auth failed|link error 8|PERMISSION|BAD_CONNECTION_ID/.test(String(e.message));
      this.emit("change");
      this.scheduleReconnect(kicked ? this.kickWaitMs : 60000, kicked ? "kick" : "error");
    }
  }

  /** @param {number} delay @param {"kick"|"error"} kind */
  scheduleReconnect(delay = 5000, kind = "error") {
    if (this.stopped) return;
    clearTimeout(this.restartTimer);
    this.nextRetryAt = Date.now() + delay;
    this.state = kind === "kick" ? "paused" : "error";
    const human = delay >= 60000 ? Math.round(delay / 60000) + " 分钟" : Math.round(delay / 1000) + " 秒";
    this.log("[account] " + (kind === "kick" ? "会话被接管，等待 " + human + "后再重连（避免顶掉手动连接）" : "将在 " + human + "后重试"));
    this.emit("change");
    this.restartTimer = setTimeout(async () => {
      if (this.stopped) return;
      this.nextRetryAt = 0;
      this.reconnects++;
      this.log("[account] 重连 #" + this.reconnects);
      this.closeChannels();
      await this.connect();
    }, delay);
  }

  /** 用户手动「立即重连」：清掉退避，马上连 */
  async reconnectNow() {
    if (this.stopped) { this.stopped = false; }
    clearTimeout(this.restartTimer);
    this.nextRetryAt = 0;
    this.reconnects++;
    this.log("[account] 手动立即重连");
    this.closeChannels();
    this.state = "connecting";
    this.emit("change");
    await this.connect();
  }

  closeChannels() {
    clearInterval(this.mouseTimer); this.mouseTimer = null;
    for (const c of [this.main, this.display, this.inputs]) { try { c && c.close(); } catch {} }
  }

  build() {
    const self = this;
    this.main = new ClinkChannel("MAIN", 1, {
      ...this.common, channelCaps: [4 + 2048], heartMs: 5000,
      onHeartbeat: () => self.touch(),
      onReady: (ch) => {
        self.netFailures = 0;
        self.state = "running";
        self.checkAllReady();
        self.emit("change");
        const li = loginInfo(self.desktopId, self.info.desktopInfo.token, "60", self.deviceCode, "");
        ch.send(112, li);
        ch.log("LOGIN_INFO sent, " + li.length + " bytes");
        self.touch();
      },
      onAuthFail: (code, ch) => {
        if (self.stopped) return;
        ch.wasKicked = true;
        self.log("[account] MAIN 认证被拒（code=" + code + "）→ 有人在用这台云电脑");
        self.scheduleReconnect(self.kickWaitMs, "kick");
      },
      onMessage: (ch, type, data) => {
        if (type === 103) {
          self.sessionId = data.readUInt32LE(0);
          self.mouseMode = data.readUInt32LE(12) === 2 ? 2 : 1;
          self.common.connectionId = self.sessionId;
          ch.log("MAIN_INIT 鼠标模式=" + (self.mouseMode === 2 ? "CLIENT(位置)" : "SERVER(相对)") + " session=" + self.sessionId);
          self.display = self.makeDisplay(); self.display.connect();
          self.inputs = self.makeInputs(); self.inputs.connect();
        } else if (type === 107) ch.log("AGENT_CONNECTED");
        else if (type === 108) ch.log("AGENT_DISCONNECTED");
        else if (type === 119) { ch.wasKicked = true; ch.log("CLIENT_OFFLINE：会话被其他客户端接管"); }
        self.touch();
      },
      onClose: (ch) => {
        if (self.stopped) return;                    // 主动 stop 时不进入重连
        const code = ch.closeCode;
        // 干净关闭（服务端 close 帧/无状态）或被显式标记 = 有人接管会话
        const clean = code === 1000 || code === 1001 || code === 1005 || code == null;
        if (clean || ch.wasKicked) {
          self.log("[account] MAIN 被服务端关闭（code=" + code + "）→ 视为被接管，等待 " + (self.kickWaitMs >= 60000 ? Math.round(self.kickWaitMs / 60000) + " 分钟" : Math.round(self.kickWaitMs / 1000) + " 秒"));
          self.scheduleReconnect(self.kickWaitMs, "kick");
        } else {
          self.netFailures = (self.netFailures || 0) + 1;
          const delay = Math.min(300000, 15000 * Math.pow(2, self.netFailures - 1)); // 15s→30→60→120→240→300s
          self.log("[account] MAIN 异常断开（code=" + code + "）→ 网络问题，第 " + self.netFailures + " 次退避 " + Math.round(delay / 1000) + "s");
          self.scheduleReconnect(delay, "error");
        }
      },
    });
  }

  makeDisplay() {
    const self = this;
    return new ClinkChannel("DISPLAY", 2, {
      ...this.common, channelCaps: [1], heartMs: 30000,
      onHeartbeat: () => self.touch(),
      onReady: (ch) => { ch.send(101, displayInit()); self.checkAllReady(); },
      onClose: () => self.scheduleChannelRestart("DISPLAY"),
    });
  }

  makeInputs() {
    const self = this;
    return new ClinkChannel("INPUTS", 3, {
      ...this.common, channelCaps: [], heartMs: 30000,
      onHeartbeat: () => self.touch(),
      onMessage: (ch, type) => {
        if (type === 111) { self.ackCount++; self.touch(); }
      },
      onReady: (ch) => {
        ch.send(103, u16(0));
        ch.log("INPUTS ready, 假鼠标每 " + self.moveSec + "s");
        self.startMouse(ch);
        self.checkAllReady();
      },
      onClose: () => self.scheduleChannelRestart("INPUTS"),
    });
  }

  scheduleChannelRestart(name) {
    if (this.stopped || !this.main || !this.main.ready) return;
    if (this.pendingChannel.has(name)) return;
    this.pendingChannel.add(name);
    this.log("[account] " + name + " 断开，3s 后单独重连");
    setTimeout(() => {
      this.pendingChannel.delete(name);
      if (this.stopped || !this.main || !this.main.ready) return;
      try {
        if (name === "DISPLAY") { this.display && this.display.close(); this.display = this.makeDisplay(); this.display.connect(); }
        if (name === "INPUTS") { this.inputs && this.inputs.close(); this.inputs = this.makeInputs(); this.inputs.connect(); }
      } catch (e) { this.log("[account] " + name + " 重连失败: " + e.message); }
    }, 3000);
  }

  startMouse(ch) {
    clearInterval(this.mouseTimer);
    let step = 0;
    const send = () => {
      if (!ch.ready || this.stopped) return;
      const ring = [[0, 0], [20, 0], [20, 20], [0, 20]][step % 4];
      const x = 1180 + ring[0], y = 680 + ring[1];
      const type = this.mouseMode === 2 ? 112 : 111;
      if (ch.send(type, Buffer.concat([u32(x), u32(y), u16(0), u8(0)]))) this.sentCount++;
      step++;
    };
    this.mouseTimer = setInterval(() => { for (let i = 0; i < 4; i++) setTimeout(send, i * 250); },
      Math.max(2, this.moveSec) * 1000);
  }

  checkAllReady() {
    const ch = [this.main, this.inputs, this.display];
    if (ch.every((c) => c && c.ready)) this.lastAllReadyAt = Date.now();
  }

  touch() { this.lastEventAt = Date.now(); }

  async checkInstance() {
    try {
      const headers = { Cookie: normalizeCookie(this.cookie), Accept: "application/json", Referer: "https://agent.teleai.com.cn/teleagent" };
      const j = await (await fetch("https://agent.teleai.com.cn/teleagent-manager/v1/instance/list", { headers })).json();
      const inst = j?.data?.[0];
      this.instanceStatus = inst ? inst.status : null;
      this.emit("change");
      return inst || null;
    } catch (e) {
      this.lastError = e.message;
      return null;
    }
  }

  snapshot() {
    const channels = {};
    for (const c of [this.main, this.display, this.inputs]) {
      if (c) channels[c.name] = { ready: c.ready, heartbeats: c.heartbeats, state: c.state };
    }
    return {
      id: this.id, name: this.name, state: this.state,
      instanceStatus: this.instanceStatus, desktopId: this.desktopId,
      mouseMode: this.mouseMode, sentCount: this.sentCount, ackCount: this.ackCount,
      reconnects: this.reconnects, startedAt: this.startedAt, lastAllReadyAt: this.lastAllReadyAt,
      kickWaitSec: Math.round(this.kickWaitMs / 1000), nextRetryAt: this.nextRetryAt,
      uptimeSec: this.startedAt ? Math.floor((Date.now() - this.startedAt) / 1000) : 0,
      lastError: this.lastError, lastEventAt: this.lastEventAt,
      channels, moveSec: this.moveSec,
      logs: this.logs.slice(-120),
    };
  }
}

/**
 * 统一成 operationToken=<用户 JWT>。
 * 2026-11 站点改版：真正的用户 JWT 放在 user_token / x-token，
 * operationToken 变成了另一种 JWT（服务端报「UserInfo JWT 解析失败」）。
 */
export function normalizeCookie(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  const pick = (name) => {
    const m = s.match(new RegExp("(?:^|;\\s*)" + name + "=([^;\\s]+)"));
    return m && m[1];
  };
  const token = pick("user_token") || pick("x-token") || pick("operationToken");
  if (token) return "operationToken=" + token;
  if (/^Em9xR4:/.test(s)) return "operationToken=" + s;
  return s.startsWith("operationToken=") ? s : "operationToken=" + s;
}

/** 只取桌面入口 URL（不做 ctyun 交换，用于 web 端嵌入） */
export async function fetchConnectUrl(rawCookie) {
  const cookie = normalizeCookie(rawCookie);
  const headers = {
    Cookie: cookie,
    "Content-Type": "application/json",
    Accept: "application/json, text/plain, */*",
    "x-client-platform": "web",
    Referer: "https://agent.teleai.com.cn/teleagent",
  };
  const list = await (await fetch("https://agent.teleai.com.cn/teleagent-manager/v1/instance/list", { headers })).json();
  if (list?.error?.code !== 0) throw new Error("instance/list 失败: " + JSON.stringify(list).slice(0, 140));
  const inst = (list.data || [])[0];
  if (!inst) throw new Error("账号下没有实例");
  const con = await (await fetch("https://agent.teleai.com.cn/teleagent-manager/v1/instance/connect", {
    method: "POST", headers, body: JSON.stringify({ id: inst.id }),
  })).json();
  if (con?.error?.code !== 0) throw new Error("connect 失败: " + JSON.stringify(con).slice(0, 140));
  return { url: con.data.connectURL, previewUrl: con.data.previewURL, status: inst.status };
}

/** TeleAgent 侧：instance/list → (start) → connect → ctyun 换连接信息 */
export async function fetchConn(rawCookie) {
  const cookie = normalizeCookie(rawCookie);
  const headers = {
    Cookie: cookie,
    "Content-Type": "application/json",
    Accept: "application/json, text/plain, */*",
    "x-client-platform": "web",
    Referer: "https://agent.teleai.com.cn/teleagent",
  };
  if (!cookie) throw new Error("缺少 operationToken");

  const list = await (await fetch("https://agent.teleai.com.cn/teleagent-manager/v1/instance/list", { headers })).json();
  if (list?.error?.code !== 0) throw new Error("instance/list 失败: " + JSON.stringify(list).slice(0, 160));
  const inst = (list.data || [])[0];
  if (!inst) throw new Error("账号下没有实例");

  if (inst.status !== 100) {
    if (inst.status === 3) {
      const st = await (await fetch("https://agent.teleai.com.cn/teleagent-manager/v1/instance/start", {
        method: "POST", headers, body: JSON.stringify({ id: inst.id }),
      })).json();
      if (st?.error?.code !== 0) throw new Error("start 失败: " + JSON.stringify(st).slice(0, 160));
    }
    // 5/2/4 等过渡态也要等；没到 100 就 connect，ctyun 会报 ECPC_1000
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 3000));
      const l = await (await fetch("https://agent.teleai.com.cn/teleagent-manager/v1/instance/list", { headers })).json();
      if (l?.data?.[0]?.status === 100) break;
    }
  }

  // connect 偶发 ECPC_1000（刚开机 ctyun 侧尚未就绪），重试几次
  let con;
  for (let i = 0; i < 5; i++) {
    con = await (await fetch("https://agent.teleai.com.cn/teleagent-manager/v1/instance/connect", {
      method: "POST", headers, body: JSON.stringify({ id: inst.id }),
    })).json();
    if (con?.error?.code === 0) break;
    if (i < 4) await new Promise((r) => setTimeout(r, 5000));
  }
  if (con?.error?.code !== 0) throw new Error("connect 失败: " + JSON.stringify(con).slice(0, 160));
  const hash = (con.data.connectURL || "").split("#")[1] || "";
  const token = new URLSearchParams(hash.split("?")[1] || "").get("token");
  if (!token) throw new Error("connectURL 里没有 token");

  const c = new CtyunClient();
  await c.negotiate();
  const r = await c.request("desktop/client/getConnectDataByToken", {
    data: { connectToken: token, osType: "windows", deviceType: "60", from: "_ai_target_" },
    anonymous: true,
  });
  if (r.body?.code !== 0) throw new Error("getConnectDataByToken 失败: " + JSON.stringify(r.body).slice(0, 160));
  return { ...r.body.data, instance: inst };
}
