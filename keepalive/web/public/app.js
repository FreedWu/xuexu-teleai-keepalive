/* 云电脑保活控制台 — 前端（浅色 / 键控增量渲染，避免整表重绘） */
// 统一处理未登录：任何 API 返回 401 直接回登录页
const realFetch = window.fetch.bind(window);
window.fetch = async (url, opts) => {
  const r = await realFetch(url, opts);
  if (r.status === 401 && !String(url).includes("/api/auth/")) {
    location.replace("/login");
    throw new Error("未登录");
  }
  return r;
};

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];

const S = {
  order: [], map: new Map(), nodes: new Map(),
  openId: null, filter: "", auto: true,
  inflight: new Set(), lastAt: 0, firstLoad: true, followLogs: true,
};

const HEALTH = {
  ok:   { cls: "p-ok",   text: "健康" },
  run:  { cls: "p-run",  text: "连接中" },
  warn: { cls: "p-warn", text: "降级" },
  err:  { cls: "p-err",  text: "异常" },
  paused:{ cls: "p-warn", text: "等待重连" },
  off:  { cls: "p-off",  text: "已停止" },
};

function fmtDur(sec) {
  if (!sec) return "—";
  if (sec < 60) return sec + "s";
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60);
  return h ? h + "h" + m + "m" : m + "m";
}
function fmtAgo(ts) {
  if (!ts) return "—";
  const d = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (d < 5) return "刚刚";
  if (d < 60) return d + "s 前";
  if (d < 3600) return Math.floor(d / 60) + "m 前";
  return Math.floor(d / 3600) + "h 前";
}
function fmtCountdown(ts) {
  const d = Math.max(0, ts - Date.now());
  const m = Math.floor(d / 60000), sec = Math.floor((d % 60000) / 1000);
  if (d <= 0) return "即将重连";
  return m + "m" + String(sec).padStart(2, "0") + "s";
}
function health(a) {
  if (a.state === "paused") return HEALTH.paused;
  if (a.state === "error") return HEALTH.err;
  if (a.state === "stopped") return HEALTH.off;
  if (a.state === "connecting") return HEALTH.run;
  const ch = a.channels || {};
  const all = ["MAIN", "DISPLAY", "INPUTS"].every((k) => ch[k] && ch[k].ready);
  if (all && a.instanceStatus === 100) return HEALTH.ok;
  // 通道被服务端 idle 关闭后会在 3s 内自动重连，90s 内的抖动不算降级
  const recent = a.lastAllReadyAt && Date.now() - a.lastAllReadyAt < 90000;
  if (recent && a.instanceStatus === 100) return HEALTH.ok;
  return HEALTH.warn;
}
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function toast(msg, type = "ok", ttl = 3200) {
  const el = document.createElement("div");
  el.className = "toast " + type;
  const span = document.createElement("span");
  span.textContent = msg;
  const close = document.createElement("button");
  close.className = "t-close";
  close.setAttribute("aria-label", "关闭提示");
  close.textContent = "×";
  close.onclick = () => el.remove();
  el.append(span, close);
  $("#toasts").append(el);
  setTimeout(() => el.remove(), ttl);
}

function confirmModal(title, text, okText = "确定") {
  return new Promise((resolve) => {
    const m = $("#modal");
    $("#modalTitle").textContent = title;
    $("#modalText").textContent = text;
    $("#modalOk").textContent = okText;
    m.hidden = false;
    $("#modalOk").focus();
    const done = (v) => { m.hidden = true; $("#modalCancel").onclick = null; $("#modalOk").onclick = null; resolve(v); };
    $("#modalCancel").onclick = () => done(false);
    $("#modalOk").onclick = () => done(true);
  });
}

function makeRow(id) {
  const el = document.createElement("div");
  el.className = "row";
  el.tabIndex = 0;
  el.setAttribute("role", "row");
  el.dataset.id = id;
  el.innerHTML = `
    <div class="cell-id">
      <div class="name"></div>
      <div class="token"></div>
      <div class="err-line" hidden></div>
    </div>
    <div><span class="pill"></span></div>
    <div><span class="pill"></span></div>
    <div class="chans"></div>
    <div class="num"></div>
    <div class="num"></div>
    <div class="num"></div>
    <div class="ops"></div>`;

  const refs = {
    name: $(".name", el), token: $(".token", el), err: $(".err-line", el),
    health: $(".pill", el), inst: $$(".pill", el)[1], chans: $(".chans", el),
    hb: $$(".num", el)[0], io: $$(".num", el)[1], dur: $$(".num", el)[2],
    ops: $(".ops", el),
  };
  for (const k of ["MAIN", "DISPLAY", "INPUTS"]) {
    const c = document.createElement("span");
    c.className = "chan";
    c.innerHTML = "<i></i>" + k;
    c.dataset.k = k;
    refs.chans.append(c);
  }
  el.addEventListener("click", (e) => { if (!e.target.closest("button")) openDrawer(id); });
  el.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openDrawer(id); }
  });
  return { el, refs };
}

function pill(node, cls, text) {
  if (node.className !== "pill " + cls) node.className = "pill " + cls;
  if (node.textContent !== text) node.textContent = text;
}

function patchRow(id) {
  const a = S.map.get(id);
  const n = S.nodes.get(id);
  if (!a || !n) return;
  const { refs, el } = n;

  refs.name.textContent = a.name || "";
  refs.token.textContent = a.cookie || "";
  refs.token.title = a.cookie || "";
  if (a.lastError) { refs.err.hidden = false; refs.err.textContent = a.lastError; refs.err.title = a.lastError; }
  else { refs.err.hidden = true; refs.err.textContent = ""; }

  const h = health(a);
  pill(refs.health, h.cls, h.text);

  const inst = a.instanceStatus;
  if (inst === 100) pill(refs.inst, "p-ok", "100 就绪");
  else if (inst === 3) pill(refs.inst, "p-err", "3 已回收");
  else if (inst == null) pill(refs.inst, "p-off", "—");
  else pill(refs.inst, "p-warn", String(inst));

  const ch = a.channels || {};
  for (const c of refs.chans.children) {
    const ok = ch[c.dataset.k] && ch[c.dataset.k].ready;
    c.classList.toggle("on", !!ok);
    c.classList.toggle("off", !ok);
  }

  const hbv = ["MAIN", "DISPLAY", "INPUTS"].map((k) => (ch[k] && ch[k].heartbeats) || 0);
  refs.hb.innerHTML = hbv[0] + '<span class="dim"> / </span>' + hbv[1] + '<span class="dim"> / </span>' + hbv[2];
  refs.io.innerHTML = (a.sentCount || 0) + '<span class="dim"> / </span>' + (a.ackCount || 0);
  if (a.state === "paused" && a.nextRetryAt) {
    refs.dur.innerHTML = '<span style="color:var(--warn)">' + fmtCountdown(a.nextRetryAt) + '</span><span class="dim"> 后重连</span>';
  } else {
    refs.dur.innerHTML = fmtDur(a.uptimeSec) + (a.reconnects ? '<span class="dim"> · 重连' + a.reconnects + "</span>" : "");
  }

  renderOps(refs.ops, a);
  el.classList.toggle("selected", S.openId === a.id);
}

const ICONS = {
  refresh: '<path d="M20 11a8 8 0 1 0-.6 3" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><path d="M20 5v6h-6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>',
  detail: '<path d="M9 6l6 6-6 6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>',
  screen: '<rect x="3" y="4" width="18" height="12" rx="2" fill="none" stroke="currentColor" stroke-width="2"/><path d="M8 20h8M12 16v4" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>',
};
function mkBtn(text, kind, onClick) {
  const b = document.createElement("button");
  b.className = "btn " + kind;
  b.type = "button";
  b.textContent = text;
  b.onclick = (e) => { e.stopPropagation(); onClick(); };
  return b;
}
function mkIconBtn(kind, label, onClick) {
  const b = document.createElement("button");
  b.className = "icon-btn icon-" + kind;
  b.type = "button";
  b.setAttribute("aria-label", label);
  b.title = label;
  b.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true">' + ICONS[kind] + "</svg>";
  b.onclick = (e) => { e.stopPropagation(); onClick(); };
  return b;
}

function renderOps(ops, a) {
  ops.textContent = "";
  if (S.inflight.has(a.id)) {
    const sp = document.createElement("span");
    sp.className = "spin";
    sp.setAttribute("role", "status");
    sp.setAttribute("aria-label", "处理中");
    ops.append(sp);
    return;
  }
  const running = a.state === "running" || a.state === "connecting";
  if (a.state === "paused") {
    ops.append(
      mkBtn("立即重连", "primary", () => act(a.id, "reconnect")),
      mkIconBtn("screen", "打开云电脑桌面", () => openDesktop(a.id)),
      mkIconBtn("refresh", "立即查询实例状态", () => act(a.id, "check")),
      mkIconBtn("detail", "查看详情", () => openDrawer(a.id)),
    );
    return;
  }
  ops.append(
    mkBtn(running ? "停止" : "启动", running ? "danger" : "primary", () => act(a.id, running ? "stop" : "start")),
    mkIconBtn("screen", "打开云电脑桌面", () => openDesktop(a.id)),
    mkIconBtn("refresh", "立即查询实例状态", () => act(a.id, "check")),
    mkIconBtn("detail", "查看详情", () => openDrawer(a.id)),
  );
}

function renderList() {
  const list = S.order.map((id) => S.map.get(id)).filter(Boolean);
  const q = S.filter.trim().toLowerCase();
  const shown = q ? list.filter((a) => (a.name + " " + (a.cookie || "")).toLowerCase().includes(q)) : list;

  const rows = $("#rows");
  const seen = new Set();
  let prev = null;
  for (const a of shown) {
    seen.add(a.id);
    let n = S.nodes.get(a.id);
    if (!n) { n = makeRow(a.id); S.nodes.set(a.id, n); }
    patchRow(a.id);
    if (prev ? prev.nextSibling !== n.el : rows.firstChild !== n.el) rows.insertBefore(n.el, prev ? prev.nextSibling : rows.firstChild);
    prev = n.el;
  }
  for (const [id, n] of S.nodes) if (!seen.has(id)) { n.el.remove(); S.nodes.delete(id); }

  $("#empty").hidden = shown.length > 0 || !S.firstLoad;
  $("#skeleton").hidden = !S.firstLoad;

  const run = list.filter((a) => a.state === "running").length;
  const healthy = list.filter((a) => health(a) === HEALTH.ok).length;
  const settled = list.filter((a) => a.instanceStatus === 100).length;
  $("#stats").innerHTML =
    '<span class="stat">账号 <b>' + list.length + "</b></span>" +
    '<span class="stat">运行中 <b>' + run + "</b></span>" +
    '<span class="stat">健康 <b>' + healthy + "</b></span>" +
    '<span class="stat">实例就绪 <b>' + settled + "</b></span>";
}

let drawerFor = null;
let revealCookie = false;
let lastLogText = "";

function openDrawer(id) {
  S.openId = id;
  S.followLogs = true;
  revealCookie = false;
  drawerFor = null;
  lastLogText = "";
  $("#drawer").classList.add("open");
  $("#drawer").setAttribute("aria-hidden", "false");
  $("#scrim").hidden = false;
  renderDrawer();
  $("#drawerClose").focus();
  for (const [, n] of S.nodes) n.el.classList.toggle("selected", n.el.dataset.id === id);
}
function closeDrawer() {
  const id = S.openId;
  S.openId = null;
  drawerFor = null;
  $("#drawer").classList.remove("open");
  $("#drawer").setAttribute("aria-hidden", "true");
  $("#scrim").hidden = true;
  for (const [, n] of S.nodes) n.el.classList.remove("selected");
  const row = id && S.nodes.get(id);
  if (row) row.el.focus();
}

function maskCookie(c) {
  const str = String(c || "");
  const m = str.match(/operationToken=([^;]+)/);
  const v = m ? m[1] : str;
  return v.length > 24 ? "operationToken=" + v.slice(0, 14) + "…" + v.slice(-6) : str;
}

function drawerHtml(a) {
  return `
    <dl class="kv">
      <dt>健康</dt><dd><span class="pill" id="kv-health"></span></dd>
      <dt>保活状态</dt><dd id="kv-state"></dd>
      <dt>实例状态</dt><dd id="kv-inst"></dd>
      <dt>desktopId</dt><dd id="kv-desktop"></dd>
      <dt>鼠标模式</dt><dd id="kv-mode"></dd>
      <dt>通道</dt><dd id="kv-chans"></dd>
      <dt>心跳 M/D/I</dt><dd id="kv-hb"></dd>
      <dt>输入 / ACK</dt><dd id="kv-io"></dd>
      <dt>运行时长</dt><dd id="kv-uptime"></dd>
      <dt>下次重连</dt><dd id="kv-next"></dd>
      <dt>最近事件</dt><dd id="kv-last"></dd>
    </dl>
    <div class="section-title">凭据</div>
    <dl class="kv"><dt>Cookie</dt><dd id="kv-cookie" style="font-family:var(--mono);font-size:11.5px"></dd></dl>
    <div class="drawer-actions">
      <button class="btn" id="revealCookie" type="button">显示完整</button>
      <button class="btn" id="copyCookie" type="button">复制 Cookie</button>
    </div>
    <div class="section-title">保活参数</div>
    <div class="addbar" style="gap:8px;align-items:flex-end">
      <div class="field sm"><label for="dMove">假鼠标间隔(秒)</label><input id="dMove" type="number" min="5" max="3600" value="${a.moveSec || 30}" /></div>
      <div class="field sm"><label for="dKick">被踢等待(秒)</label><input id="dKick" type="number" min="0" max="86400" value="${a.kickWaitSec ?? 1800}" /></div>
      <button class="btn" id="saveParams" type="button">保存</button>
    </div>
    <div class="section-title">日志</div>
    <div class="logs" id="dLogs" tabindex="0" aria-label="运行日志"></div>
    <div class="drawer-actions">
      <button class="btn" id="dToggle" type="button"></button>
      <button class="btn" id="dDesktop" type="button">打开桌面</button>
      <button class="btn" id="dCheck" type="button">查状态</button>
      <button class="btn danger" id="dDelete" type="button">删除账号</button>
    </div>`;
}

function wireDrawer(a) {
  $("#revealCookie").onclick = () => {
    revealCookie = !revealCookie;
    $("#revealCookie").textContent = revealCookie ? "隐藏" : "显示完整";
    $("#kv-cookie").textContent = revealCookie ? (a.cookie || "") : maskCookie(a.cookie);
  };
  $("#copyCookie").onclick = async () => {
    try { await navigator.clipboard.writeText(a.cookie || ""); toast("Cookie 已复制"); }
    catch { toast("复制失败，请手动选择", "err"); }
  };
  $("#saveParams").onclick = async () => {
    const moveSec = Math.max(5, Number($("#dMove").value) || 30);
    const kickWaitSec = Math.max(0, Number($("#dKick").value));
    try {
      const r = await fetch("/api/accounts/" + a.id, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ moveSec, kickWaitSec }) });
      if (!r.ok) throw new Error("HTTP " + r.status);
      toast("已保存：间隔 " + moveSec + "s / 被踢等待 " + kickWaitSec + "s");
      await refresh();
    } catch (e) { toast("保存失败：" + e.message, "err"); }
  };
  $("#dDesktop").onclick = () => openDesktop(a.id);
  $("#dToggle").onclick = () => {
    const cur = S.map.get(a.id)?.state;
    act(a.id, cur === "paused" ? "reconnect" : (cur === "running" ? "stop" : "start"));
  };
  $("#dCheck").onclick = () => act(a.id, "check");
  $("#dDelete").onclick = async () => {
    const ok = await confirmModal("删除账号", "将停止保活并删除“" + (a.name || "") + "”，此操作不可撤销。", "删除");
    if (!ok) return;
    await fetch("/api/accounts/" + a.id, { method: "DELETE" });
    toast("已删除");
    closeDrawer();
    await refresh();
  };
  const logEl = $("#dLogs");
  logEl.addEventListener("scroll", () => {
    S.followLogs = logEl.scrollTop + logEl.clientHeight >= logEl.scrollHeight - 8;
  });
}

function setText(id, text) {
  const el = document.getElementById(id);
  if (el && el.textContent !== text) el.textContent = text;
}

function updateDrawer(a) {
  const ch = a.channels || {};
  const h = health(a);
  const hp = $("#kv-health");
  if (hp) { hp.className = "pill " + h.cls; hp.textContent = h.text; }
  setText("kv-state", a.state);
  setText("kv-inst", a.instanceStatus == null ? "—" : String(a.instanceStatus));
  setText("kv-desktop", a.desktopId || "—");
  setText("kv-mode", a.mouseMode === 2 ? "CLIENT · 绝对坐标" : "SERVER · 相对位移");
  setText("kv-chans", ["MAIN", "DISPLAY", "INPUTS"].map((k) => k + (ch[k] && ch[k].ready ? " ✓" : " ✕")).join("   "));
  setText("kv-hb", ["MAIN", "DISPLAY", "INPUTS"].map((k) => (ch[k] && ch[k].heartbeats) || 0).join(" / "));
  setText("kv-io", (a.sentCount || 0) + " / " + (a.ackCount || 0));
  setText("kv-uptime", fmtDur(a.uptimeSec) + " · 重连 " + (a.reconnects || 0) + " 次");
  setText("kv-last", fmtAgo(a.lastEventAt) + (a.lastError ? "  " + a.lastError : ""));

  const ck = $("#kv-cookie");
  if (ck && !revealCookie) ck.textContent = maskCookie(a.cookie);

  const mv = $("#dMove");
  if (mv && document.activeElement !== mv && !mv.dataset.touched) mv.value = a.moveSec || 30;

  setText("kv-next", a.state === "paused" && a.nextRetryAt
    ? fmtCountdown(a.nextRetryAt) + " 后自动重连（被踢后避免顶掉手动会话）"
    : "—");

  const tog = $("#dToggle");
  if (tog) {
    const running = a.state === "running" || a.state === "connecting";
    const label = a.state === "paused" ? "立即重连" : (running ? "停止保活" : "启动保活");
    if (tog.textContent !== label) tog.textContent = label;
    const cls = "btn " + (a.state === "paused" ? "primary" : (running ? "danger" : "primary"));
    if (tog.className !== cls) tog.className = cls;
  }

  const logEl = $("#dLogs");
  if (logEl) {
    const logs = (a.logs || []).slice(-120);
    const txt = logs.join("\n") || "(暂无日志)";
    if (txt !== lastLogText) {
      const atBottom = logEl.scrollTop + logEl.clientHeight >= logEl.scrollHeight - 4;
      logEl.textContent = txt;
      lastLogText = txt;
      if (atBottom || S.followLogs) logEl.scrollTop = logEl.scrollHeight;
    }
    const title = logEl.parentElement?.previousElementSibling;
    if (title && title.classList.contains("section-title")) title.textContent = "日志（最近 " + logs.length + " 行）";
  }
}

function renderDrawer() {
  if (!S.openId) return;
  const a = S.map.get(S.openId);
  if (!a) { closeDrawer(); return; }
  $("#drawerTitle").textContent = a.name || "账号详情";
  const body = $("#drawerBody");
  if (drawerFor !== a.id) {
    body.innerHTML = drawerHtml(a);
    drawerFor = a.id;
    lastLogText = "";
    revealCookie = false;
    const mv = $("#dMove");
    if (mv) mv.addEventListener("input", () => { mv.dataset.touched = "1"; });
    wireDrawer(a);
  }
  updateDrawer(a);
}

let desk = { id: null, wasRunning: false, timer: null };

async function openDesktop(id) {
  const a = S.map.get(id);
  if (!a) return;
  closeDrawer();
  desk.id = id;
  desk.wasRunning = a.state === "running" || a.state === "connecting";
  $("#deskTitle").textContent = (a.name || "云电脑") + " · 桌面";
  $("#deskHint").textContent = "正在连接…";
  $("#deskLoading").classList.remove("hide");
  $("#desktop").hidden = false;
  document.body.style.overflow = "hidden";

  try {
    // 先让出会话，避免官方客户端和我们抢
    if (desk.wasRunning) {
      await fetch("/api/accounts/" + id + "/stop", { method: "POST" });
      toast("保活已暂停，桌面接管会话", "ok", 2600);
    }
    const r = await fetch("/api/accounts/" + id + "/desktop");
    const j = await r.json();
    if (!j.ok) throw new Error(j.error || ("HTTP " + r.status));
    $("#deskExternal").href = j.url;
    $("#deskFrame").src = j.url;
    clearTimeout(desk.timer);
    desk.timer = setTimeout(() => {
      $("#deskLoading").classList.add("hide");
      $("#deskHint").textContent = "已连接 · 可直接操作";
    }, 12000);
    refresh();
  } catch (e) {
    $("#deskHint").textContent = "打开失败";
    $("#deskLoading").classList.add("hide");
    toast("打开桌面失败：" + e.message, "err", 5000);
  }
}

async function closeDesktop() {
  const id = desk.id;
  const restore = desk.wasRunning;
  desk.id = null;
  desk.wasRunning = false;
  clearTimeout(desk.timer);
  $("#desktop").hidden = true;
  $("#deskFrame").src = "about:blank";
  document.body.style.overflow = "";
  if (id && restore) {
    // 等官方客户端释放会话后再恢复保活
    setTimeout(async () => {
      try {
        await fetch("/api/accounts/" + id + "/start", { method: "POST" });
        toast("桌面已关闭，保活已恢复", "ok", 3000);
        await refresh();
      } catch (e) { toast("恢复保活失败：" + e.message, "err", 4000); }
    }, 4000);
    toast("桌面已关闭，4 秒后恢复保活", "ok", 3000);
  }
  await refresh();
}

async function act(id, action, opts = {}) {
  if (S.inflight.has(id)) return { ok: false, error: "busy" };
  S.inflight.add(id);
  patchRow(id);
  const a = S.map.get(id);
  const label = { start: "启动", stop: "停止", check: "查询状态", reconnect: "立即重连" }[action] || action;
  let result = { ok: true };
  try {
    const r = await fetch("/api/accounts/" + id + "/" + action, { method: "POST" });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || ("HTTP " + r.status));
    if (!opts.quiet) toast((a ? a.name : "") + " · " + label + "完成", "ok", 2200);
  } catch (e) {
    result = { ok: false, error: e.message };
    if (!opts.quiet) toast(label + "失败：" + e.message, "err", 4200);
  } finally {
    S.inflight.delete(id);
    if (!opts.skipRefresh) await refresh();
    else patchRow(id);
  }
  return result;
}

async function addAccount(e) {
  e.preventDefault();
  const name = $("#name").value.trim();
  const cookie = $("#cookie").value.trim();
  const moveSec = Math.max(5, Number($("#move").value) || 30);
  if (!cookie) { $("#cookie").focus(); return; }
  const btn = $("#addBtn");
  btn.disabled = true;
  const old = btn.innerHTML;
  btn.innerHTML = '<span class="spin"></span> 添加中…';
  try {
    const r = await fetch("/api/accounts", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name, cookie, moveSec }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || ("HTTP " + r.status));
    toast("已添加，正在建立连接…");
    $("#cookie").value = ""; $("#name").value = "";
    await refresh();
  } catch (err) {
    toast("添加失败：" + err.message, "err", 4500);
  } finally {
    btn.disabled = false;
    btn.innerHTML = old;
  }
}

async function bulk(action) {
  const list = S.order.map((id) => S.map.get(id)).filter(Boolean);
  const targets = action === "start" ? list.filter((a) => a.state !== "running") : list.filter((a) => a.state === "running");
  if (!targets.length) { toast(action === "start" ? "没有需要启动的账号" : "没有正在运行的账号", "ok", 2000); return; }

  const label = action === "start" ? "启动" : "停止";
  const btn = action === "start" ? $("#startAll") : $("#stopAll");
  const old = btn.textContent;
  btn.disabled = true;
  btn.innerHTML = '<span class="spin"></span> ' + label + "中…";
  try {
    // 并行执行：所有目标同时发起，结束统一刷新一次
    const results = await Promise.all(targets.map((a) => act(a.id, action, { quiet: true, skipRefresh: true })));
    await refresh();
    const ok = results.filter((r) => r.ok).length;
    const fail = results.length - ok;
    if (fail === 0) toast(label + "完成：" + ok + " 个账号", "ok", 2600);
    else {
      const first = results.find((r) => !r.ok);
      toast(label + "完成：成功 " + ok + "，失败 " + fail + "（" + (first ? first.error : "") + "）", "err", 5000);
    }
  } finally {
    btn.disabled = false;
    btn.textContent = old;
  }
}

async function loadMe() {
  try {
    const j = await (await fetch("/api/auth/me")).json();
    if (j.user) $("#whoami").textContent = j.user;
  } catch {}
}

$("#btnLogout").onclick = async () => {
  await fetch("/api/auth/logout", { method: "POST" });
  location.replace("/login");
};

$("#btnPwd").onclick = () => {
  $("#pwdMsg").textContent = "";
  ["#pwOld", "#pwNew", "#pwNew2"].forEach((s) => { $(s).value = ""; });
  $("#pwdModal").hidden = false;
  $("#pwOld").focus();
};
$("#pwdCancel").onclick = () => { $("#pwdModal").hidden = true; };
$("#pwdSave").onclick = async () => {
  const oldPw = $("#pwOld").value, next = $("#pwNew").value, again = $("#pwNew2").value;
  const msg = $("#pwdMsg");
  if (next.length < 8) { msg.textContent = "新口令至少 8 位"; return; }
  if (next !== again) { msg.textContent = "两次输入不一致"; return; }
  try {
    const r = await fetch("/api/auth/password", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ old: oldPw, next }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || ("HTTP " + r.status));
    $("#pwdModal").hidden = true;
    toast("口令已更新");
  } catch (e) { msg.textContent = e.message; }
};

async function refresh() {
  try {
    const r = await fetch("/api/accounts", { cache: "no-store" });
    const j = await r.json();
    const list = j.accounts || [];
    S.order = list.map((a) => a.id);
    S.map = new Map(list.map((a) => [a.id, a]));
    S.lastAt = Date.now();
    if (S.firstLoad) { S.firstLoad = false; $("#skeleton").hidden = true; }
    renderList();
    if (S.openId) renderDrawer();
    $("#refreshNote").textContent = "更新于 刚刚";
  } catch {
    $("#refreshNote").textContent = "刷新失败";
  }
}

$("#addForm").addEventListener("submit", addAccount);
$("#filter").addEventListener("input", (e) => { S.filter = e.target.value; renderList(); });
$("#auto").addEventListener("change", (e) => { S.auto = e.target.checked; if (S.auto) refresh(); });
$("#startAll").onclick = () => bulk("start");
$("#stopAll").onclick = () => bulk("stop");
$("#drawerClose").onclick = closeDrawer;
$("#deskClose").onclick = closeDesktop;
$("#deskReload").onclick = () => { if (desk.id) openDesktop(desk.id); };
$("#scrim").onclick = closeDrawer;
$("#modalCancel").onclick = () => { $("#modal").hidden = true; };
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    if (!$("#pwdModal").hidden) { $("#pwdModal").hidden = true; return; }
    if (!$("#modal").hidden) { $("#modal").hidden = true; return; }
    if (!$("#desktop").hidden) { closeDesktop(); return; }
    if (S.openId) closeDrawer();
  }
});
setInterval(() => {
  if (S.lastAt) $("#refreshNote").textContent = "更新于 " + fmtAgo(S.lastAt).replace(" 前", "前");
  for (const id of S.order) {
    const acc = S.map.get(id);
    if (acc && acc.state === "paused" && acc.nextRetryAt) patchRow(id);
  }
}, 1000);
document.addEventListener("visibilitychange", () => { if (!document.hidden && S.auto) refresh(); });

loadMe();
refresh();
setInterval(() => { if (S.auto && !document.hidden) refresh(); }, 2000);
