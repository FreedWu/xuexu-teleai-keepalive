# TeleAgent 云电脑保活（teleai-keepalive）

复刻天翼云电脑 Web 客户端的 **CLINK 协议**，为 TeleAgent（星辰超级智能体）云电脑提供协议级保活，并附带一个多账号 Web 控制台——能看状态、能开桌面、能远程操作。

> 仅用于**你自己账号下**的云电脑。所有凭据只存在本机，默认只监听 `127.0.0.1`。

---

## 它到底做了什么

普通"keep-alive"脚本只能定时打个 HTTP，但云电脑的空闲判定看的是**桌面会话本身**。这个项目直接复刻了官方客户端的连接链路：

```
TeleAgent(operationToken) → instance/connect → ctyun 连接信息（含 mTLS 证书）
     → CLINK 三通道（MAIN / DISPLAY / INPUTS）
     → 每 5s / 30s 心跳 + PING→PONG + 定期鼠标输入 → 服务端视角就是"有人在用"
```

配套能力：

| 能力 | 说明 |
|---|---|
| 多账号并行 | 每账号一个独立 worker，独立会话、独立心跳与输入 |
| 自动拉起 | 实例被回收（status=3）自动 `start`，就绪后重连 |
| 被踢保护 | 你手动打开桌面时，保活**主动等 30 分钟**再回来，避免把你顶下线 |
| 断线自愈 | MAIN 断 → 整体重建；DISPLAY/INPUTS 断 → 3s 单通道重连；网络抖动指数退避 |
| 应用内桌面 | 内嵌官方 Web 客户端，可显示可操作；打开时自动让出会话，关闭 4s 后恢复保活 |
| 管理员鉴权 | scrypt 口令 + 签名会话 Cookie + 登录限流 + CSRF 来源校验 |

---

## 快速开始

要求：**Node.js ≥ 20**（用到全局 fetch、`node:crypto` 的 scrypt）。

```bash
npm install          # 只有一个依赖：ws

# 首次启动：设置管理员口令（写入 web/data/auth.json）
npm start -- --password '你的口令'
# 之后直接
npm start            # http://127.0.0.1:8787
```

首次没有口令时也可以启动，打开 `http://127.0.0.1:8787/login` 在页面上设置——**只允许服务器本机**完成初始化，远程访问会被拒。

> `npm start` 等价于 `node keepalive/web/server.mjs --port 8787`。

---

## 使用

### 1. 拿到登录 Cookie

登录 <https://agent.teleai.com.cn/teleagent> → F12 → Network → 任意一条 `/teleagent-manager/v1/...` 请求 → 复制请求头里的整段 `Cookie`。

脚本会自动取出其中的 `user_token`（`Em9xR4:` + JWT，约 29 天有效）。2026-11 站点改版后 `operationToken` 变成了另一种 JWT，单独粘贴会报 4001「UserInfo JWT 解析失败」；请粘贴**整段 Cookie**（或 `user_token` 的值）。`operToken`、`consoleDataKey` 非必需。

### 2. 添加账号

登录控制台 → 顶部输入框粘贴 token + 备注名 → 「添加并启动」。

每行会显示：健康度、实例状态（100 就绪 / 3 已回收）、三通道指示灯、心跳数、输入/ACK、运行时长。

### 3. 打开云电脑桌面

点行内**显示器图标**或抽屉里「打开桌面」：

- 内嵌官方 Web 客户端，鼠标键盘直接可用；
- 打开时保活自动 `stop` 让出会话，关闭后 4 秒自动恢复；
- 顶栏可「重载」「新窗口打开」「关闭桌面」。

### 4. 被踢保护

你手动打开桌面 / 别的客户端接管时，保活会进入 **等待重连**，默认 30 分钟后再回来，界面显示倒计时。

- 想立刻抢回来：点「立即重连」；
- 想改等待时长：抽屉里「被踢等待(秒)」，或 `PATCH /api/accounts/:id {kickWaitSec}`，0 = 不等待。

### 5. 命令行（单账号）

```bash
node keepalive/clink-keepalive.mjs --cookie "operationToken=..." --move 30
```

---

## 配置

| 项 | 位置 | 默认 |
|---|---|---|
| 端口 / 监听地址 | 启动参数 `--port` / `--host` | `8787` / `127.0.0.1` |
| 管理员口令 | `--password` 或界面齿轮 | — |
| 假鼠标间隔 | 账号字段 `moveSec` | 30s |
| 被踢等待 | 账号字段 `kickWaitSec` | 1800s |
| 账号数据 | `keepalive/web/data/accounts.json` | 0600 |
| 鉴权数据 | `keepalive/web/data/auth.json` | 0600 |

**这两个 json 里有明文 token 和口令哈希，已被 `.gitignore` 排除，切勿提交或外发。**

---

## HTTP API

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/auth/me` | 当前登录态 |
| POST | `/api/auth/login\|setup\|logout\|password` | 鉴权 |
| GET | `/api/accounts` | 全部账号快照（状态/通道/心跳/输入/日志尾） |
| POST | `/api/accounts` | `{name,cookie,moveSec,kickWaitSec}` 新增并启动 |
| PATCH / DELETE | `/api/accounts/:id` | 改参数 / 删除 |
| POST | `/api/accounts/:id/start\|stop\|check\|reconnect` | 启动 / 停止 / 查状态 / 立即重连 |
| GET | `/api/accounts/:id/desktop` | 取桌面入口 URL |

---

## 目录结构

```
keepalive/
├─ clink-core.mjs        CLINK 协议：SPICE 票据、通道状态机、消息帧
├─ clink-worker.mjs      单账号 worker：连接、三通道、心跳、输入、自愈、被踢退避
├─ clink-keepalive.mjs   CLI 入口
├─ ctyun-api.mjs         ctyun 传输层：RSA 协商 + AES 请求加密 + 签名头
├─ auth.mjs              管理员鉴权：scrypt + HMAC 会话 + 限流
├─ guest-keepalive.ps1   云电脑内部兜底（可选，guest 侧真实输入）
└─ web/
   ├─ server.mjs         纯 node:http 服务 + API
   └─ public/            控制台前端（原生 JS，无构建）
```

---

## 常见问题

**token 过期了**
控制台对应账号变「异常」，换一条新的登录 Cookie（抽屉里改，或删除重建）。

**实例一直 3（已回收）**
worker 会自动 `start` 并等就绪；若长时间不动，点「查状态」看 `statusReason`。

**桌面打不开 / 白屏**
该项目依赖浏览器能访问 `pc.ctyun.cn`。纯内网或离线环境不可用——那需要自研画面解码，另说。

**健康度闪「降级」**
DISPLAY 通道会被服务端按空闲关闭，3 秒内自动重连；健康度有 90 秒宽限，偶尔闪一下属正常。

**能开到局域网吗**
可以 `--host 0.0.0.0`，但接口只有口令保护、没有 TLS。对外请套一层 HTTPS 反向代理，Cookie 才能加 `Secure`。

---

## 安全与合规

- 凭据仅存本机（`0600`，已 gitignore）；请勿把 `accounts.json` / `auth.json` 提交或发人。
- 登录失败 5 次锁定 5 分钟；非 GET 请求校验 `Origin`。
- 请只对自己有权使用的云电脑启用保活，并遵守云服务商的套餐与使用条款。
- 协议实现依据官方前端 `main.1fb514.js`（版本 `204000200`）；厂商升级后可能失效，届时会以业务错误码的形式暴露。
