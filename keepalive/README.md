# TeleAgent 云电脑保活

数据来源：`星晨智能体-2026-11-16.json`（146 条请求，2026-11-16 20:33–20:35 CST）

## 一、日志里能确定的生命周期机制

| 请求 | 关键字段 | 含义 |
|---|---|---|
| `GET /teleagent-manager/v1/instance/list` | `{id, status, statusReason, connectTimeout:600}` | 前端每 ~3.3s 轮询一次，纯查询，无副作用 |
| `POST /teleagent-manager/v1/instance/start` `{id}` | 首次返回 `status:5, timeoutAt=请求时刻+900s` | 开机；900s 是本次开机操作的超时窗口 |
| 同上，状态流转 | 3 → 5 → 2 → 4 → 100（68s） | 3=已关机/回收，100=就绪 |
| `POST /teleagent-manager/v1/instance/connect` `{id}` | 返回 `connectURL`（`pc.ctyun.cn/#/fullview?token=` + 224 字符不透明 token）、`previewURL` | 换取云电脑桌面的一次性入口 |
| `POST desk.ctyun.cn:8810/api/desktop/client/getConnectDataByToken` | 返回 15.7KB 加密 `edata` | 真正的桌面连接参数（地址/凭据），加密下发 |
| `POST /api/desktop/client/state` | body `{data:"..."}`（加密），头带 `CTG-*` 签名 + `X-AUTH-TOKEN` | 客户端状态上报；本次抓包返回 `40011 无法获取签名信息`，说明不能裸重放 |

由此得到三条结论：

1. **实例生命周期由 teleagent-manager 管**：被回收后 `status=3`，`start` 可原地拉起，`connect` 重新拿入口。
2. **桌面会话在 ctyun 侧**（pc.ctyun.cn），入口 token 从 `connect` 换，短时有效（抓到的那次 JWT 头部 `iat=12:05:07`，实际使用 12:35:07）。
3. **`instance/list` 轮询不是保活**：它只是前端查状态（日志里 24 次、间隔 3.3s），不产生任何活跃信号。真正能重置空闲计时的是**桌面会话里的用户输入**，日志里 1 小时阈值看不到，前端只留了文案「长时间未活跃已关机」（`resourceRecycled*`）。

> 注意：日志里还有 `connectTimeout:600`（就绪后 600s 内必须建立桌面连接）和 `timeoutAt=+900s`（开机操作超时），这两个是明确的窗口值，和"1 小时空闲回收"不是同一层。

## 二、四种打法

| 方案 | 作用点 | 稳定性 | 成本 | 建议 |
|---|---|---|---|---|
| A. 客户机内假输入 | 云电脑 guest 侧 | 最高（就是真实输入） | 一个计划任务 | **首选** |
| B. 宿主机 Playwright 常驻桌面页 | pc.ctyun.cn 页面 | 高，但依赖 token 不过期 | 一个常驻进程 | 无人值守时配合 C |
| C. 看门狗自动拉起 | teleagent-manager | 兜底，被回收后自动恢复 | 一个控制台脚本 | **必配** |
| D. 复刻 `state` 心跳 | ctyun 网关 | 低，签名/加密易变 | 需逆向 chunk + wasm | 不推荐 |

## 三、落地

### A. 云电脑内部（推荐，先做这个）

把 `guest-keepalive.ps1` 放到云电脑里，注册成登录自启的计划任务（**必须用交互用户身份，SYSTEM/服务会话注入的输入进不了桌面**）：

```powershell
# 在云电脑内以管理员 PowerShell 执行
New-Item -ItemType Directory -Force C:\Tools | Out-Null
Copy-Item .\guest-keepalive.ps1 C:\Tools\

$act = New-ScheduledTaskAction -Execute "powershell.exe" `
  -Argument '-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File C:\Tools\guest-keepalive.ps1 -IntervalSeconds 300'
$trg = New-ScheduledTaskTrigger -AtLogOn
$set = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit 0
Register-ScheduledTask -TaskName "TeleAgentKeepAlive" -Action $act -Trigger $trg -Settings $set -RunLevel Highest -Force
```

脚本行为：每 300s（+0~30s 抖动）注入 1px 鼠标往返 + F15，同时 `SetThreadExecutionState` 阻止休眠/熄屏；日志写 `%ProgramData%\TeleAgentKeepAlive\keepalive.log`。

### B. 宿主机常驻桌面页

```bash
npm i playwright && npx playwright install chromium
node desktop-keepalive.mjs "https://pc.ctyun.cn/#/fullview?token=..." 300
```

每 300s 在右下角画 12px 小圈（只 move 不点击，避免误触桌面 UI）+ F15；检测到跳到 login/expired 就以退出码 2 结束，交给 C 重新取 URL。

### C. 看门狗（被回收也能自己回来）

登录 `https://agent.teleai.com.cn/teleagent` → F12 → Console → 粘贴 `watchdog.console.js`。
每 60s 查 `instance/list`：`status=3` 就 `start`，轮询到 `status=100` 再 `connect`，把新 `connectURL` 塞进页签。停止用 `__taKeepAlive.stop()`。

### D. 协议复刻结果（已对线上验证）

客户端源码：`https://deskcdn.ctyun.cn/pccdnstatic/js/main.1fb514.js`（3.2 MB，未混淆的 webpack 产物）

**传输层**（`CtyunClient` 已完整实现）：

| 环节 | 实现 |
|---|---|
| 密钥协商 | `GET /api/cdserv/client/getServData` → `POST /api/auth/client/negotiationEncKey`，本地生成 RSA-2048 公钥（SPKI/base64）作为 `certData` |
| 取回 AES key | `encKey` 用 **RSA PKCS#1 v1.5** 私钥解密 → 32 字节 ASCII key；`encData` 用 **AES-256-CBC / IV=全 0 / PKCS7** 解密 → `{"eid":"<96 hex>","evalue":"<32 字符>"}` |
| 请求体加密 | POST：`{"data": base64(AES-256-CBC(JSON.stringify(payload), key=evalue))}`；GET：`?eUrlParams=<同样加密后的 query string>` |
| 头部 | `CTG-REQDATA-ETYPE: 2` + `CTG-NEGO-EKEYID: eid` + `CTG-APPMODEL/DEVICECODE/DEVICETYPE/REQUESTID/TIMESTAMP/VERSION/SOFTWARECODE` |
| 登录态签名 | `CTG-SIGNATURESTR = MD5(deviceType+requestId+tenantId+timestamp+userId+version+secretKey).toUpperCase()`（`generatorSignJS` → `Fx` = `md5` hex） |
| 响应解密 | 响应头 `ctg-rspdata-etype: 2` 时，`edata` 用同一 key 解 AES |

**线上实测**（`node probe-protocol.mjs`，2026-11-16 20:56 CST）：

| 调用 | 结果 | 说明 |
|---|---|---|
| `getServData` | `code:0`，`bodyMsgEType:["2","3"]` | 匿名可达 |
| `negotiationEncKey` | 成功解出 `{eid, evalue}` | 密钥交换算法完全对上 |
| `getConnectDataByToken`（假 token） | `{"code":58100,"msg":"使用的token失效"}` | **服务端成功解密了我们的加密包**，只是 token 不认 |
| `desktop/client/state`（匿名） | `{"code":40011,"msg":"请求不正确，无法获取签名信息"}` | 与抓包里那条 40011 完全一致 |
| `desktop/client/state`（带签名） | `{"code":40010,"msg":"当前登录信息已过期，请重新登录"}` | 签名头一加，报错就推进到"登录态" |

**结论（重要）**：`/api/desktop/client/state` **不是心跳，是"查桌面状态"**：

- 懒加载 chunk 里的调用点全部是业务场景：`getDesktopState({objId,objType})` → 读 `desktopState/runningTask`，用于开机动画、救援模式轮询、`agent 心跳异常` 弹窗判断（`8246.js`：`if(clinkState===DISCONNECTED||CONNECTING||CONNECTFAILED) ...`）。
- 它要求**登录态签名**，TeleAgent 那条匿名（`connectToken`）链路根本调不通——抓包里它返回 40011 就是这个原因，前端 catch 后当默认值处理。
- 真正的 30 秒心跳在 **CLINK 长连接**里：`heartInterval = 3e4`，`sendHeartBeat()` 发 `CLINK_MSGC_HEARTBEAT(7)`，跑在 `wss://<host>/<desktopId>/<CHANNEL>` 上，连接参数（`desktopId/token/clientCert/clientKey/caCert`）由 `getConnectDataByToken` 的加密 `edata` 下发，是 mTLS + 自定义二进制协议（`CLINK_MAGIC:"REDQ"`，SPICE 派生）。

所以：**复刻 `state` 对保活没有任何作用**；它只能用来在登录态下查询桌面状态。要协议级保活只有两条路——复刻 CLINK WS 握手（工作量大，且没有有效 token 无法验证），或者让真客户端跑起来（方案 B，页面自己会发 30 s 心跳）。

### 凭据从哪来（cookie 是哪个站的）

要的是 **`https://agent.teleai.com.cn`（星辰超级智能体）** 的登录态，不是 pc.ctyun.cn：

| 名称 | 形态 | 是否需要 |
|---|---|---|
| `operationToken` | `Em9xR4:` + JWT（664 字符，`exp` 约 29 天后） | **只要这一个就够了**（实测） |
| `operToken` | JWT（`tokenType:"uc_auth_token_ty"`） | 不需要（单带它反而 401） |
| `consoleDataKey` | `U2FsdGVkX1…` AES 密文 | 不需要 |

实测（同一台实例，2026-11-16 21:05）：

```
无 cookie                        401 {"code":"4001","message":"当前令牌是否存在"}
仅 operationToken                200 {"error":{"code":0},"data":[{...,"status":100}]}
仅 operationToken（不带 x-token）  200   ← x-token 头也可以省
仅 operToken                     401 {"code":"4001","message":"当前令牌是否存在"}
operToken + operationToken       200
三个全带                          200
```

`x-token` 头（抓包里等于 operationToken 值）实测也可以省，脚本会自动带上，不影响。

获取方式：浏览器登录 `https://agent.teleai.com.cn/teleagent` → F12 → Network → 随便点一条 `/teleagent-manager/v1/...` 请求 → Request Headers → 整段 `Cookie:` 复制给 `--cookie`。

有效期很短（JWT）。我拿日志里 20:33 的 Cookie 在 21:03 实测已失效：

```
{"code":"4001","message":"UserInfo JWT 解析失败", ...}
```

脚本遇到这种情况会直接 `退出码 2` 并提示重新登录，不会静默空转。

> pc.ctyun.cn 不需要任何 cookie：桌面入口是 `connectToken` 换的匿名会话。只想跑一次的话，在浏览器里点开云电脑后从地址栏抠 `token=` 后面那段，直接 `--token` 就行。

### 复刻出来的工具怎么用

```bash
# 1) 验证协议（匿名可达，随时可跑）
node probe-protocol.mjs

# 2) state 循环（三种凭据，按需选一种）
node state-heartbeat.mjs --cookie "uc_login_flow=...; ..."   --interval 300   # 自动 connect 换 token
node state-heartbeat.mjs --token <connectURL 里的 token>      --interval 300
node state-heartbeat.mjs --auth '{"tenantId":1,"userId":2,"secretKey":"...","token":"..."}' --interval 300

# 3) 代码里直接用
import { CtyunClient } from "./ctyun-api.mjs";
const c = new CtyunClient(); await c.negotiate();
const info = await c.connectByToken(token);   // 解密后的桌面连接信息（desktopId / token / 证书）
```

`state-heartbeat.mjs` 退出码：`0` 正常、`2` 凭据失效（token/登录态过期，需要重新 connect 或重新登录）。

## 六、协议级保活（CLINK 长连接，已实测）

`clink-keepalive.mjs` 复刻了 pc.ctyun.cn 客户端的 CLINK 会话，不做浏览器、不用 Playwright，纯 Node 维持一条真实桌面连接。

### 握手链路（全部实测通过）

| 步骤 | 内容 |
|---|---|
| 网关 | `wss://<desktopInfo.clinkLvsOutHost>/clinkProxy/<desktopId>/<CHANNEL>`（本例 `jsyz1b6-deskmgr.ctyun.cn:9011`；默认值 `deskmsgz.ctyun.cn:9011` 在部分网络不可达，必须用连接信息里的 LVS 地址） |
| 1 | WS 升级，subprotocol `binary`，带 `Origin: https://pc.ctyun.cn` |
| 2 | 发送 JSON：`{type,ssl:1,host:internalIp,port:internalPort,ca,cert,key,servername,oqs:0}`（证书/私钥是**连接信息里的 base64**，代理自己解码，传 PEM 会报 `failed to decode_base64,cert`） |
| 3 | 服务端回单字节 `0x01` |
| 4 | 发 link：`REDQ` + 版本 2.2 + size，随后 `connection_id(u32), channel_type(u8), channel_id(u8), num_common(u32), num_channel(u32), caps_offset(u32=18)` + caps；common_caps=`0x9`（AUTH_SELECTION\|MINI_HEADER） |
| 5 | 收 link reply：`error(u32)` + **162 字节 SPKI 公钥** + caps 表，error=0 继续 |
| 6 | 票据：SPICE `spice_encrypt_link`（SHA1-OAEP 手工填充 + 裸 RSA 1024），**口令为空**（0 字节，实测唯一可用；JS 源码写 `String.fromCharCode(0)` 但服务端只认空） |
| 7 | 发 `auth_mechanism(u32=1 AUTH_SPICE) + 128 字节票据` → 回 `0` 即 READY |
| 8 | 后续为 `kn` 帧：`type(u16) + size(u32) + data` |

### 保活动作

| 通道 | 关键点 |
|---|---|
| MAIN (1) | READY 后发 `CLINK_MSGC_MAIN_CLIENT_LOGIN_INFO(112)`（desktopId + 会话 token + deviceType/deviceCode/userAccount，36 字节头 + 4 个 NUL 结尾串）；**5 秒**一次 `HEARTBEAT(7)` |
| DISPLAY (2) | READY 后发 `DISPLAY_INIT(101)`；30 秒心跳 |
| INPUTS (3) | READY 后发 `KEY_MODIFIERS(103)`；30 秒心跳；每 N 秒发 `MOUSE_POSITION(112)`（`x u32,y u32,buttons u16,display_id u8`，共 11 字节） |
| 公共 | 服务端 `PING(4)` 必回 `PONG(3)`；`SET_ACK(3)` 回 `ACK_SYNC(1)`；`HEARTBEAT_RES(9)` 无需处理 |
| 时序 | **DISPLAY/INPUTS 必须在 MAIN_INIT(103) 之后开**，`connection_id` 取 MAIN_INIT 里的 `session_id`，否则回 `auth code 8 (BAD_CONNECTION_ID)` |

### 实测记录（2026-11-16 21:31 CST，95 秒会话）

```
[MAIN]    READY (auth ok), heartbeat 5000ms
[MAIN]    LOGIN_INFO sent, 395 bytes
[MAIN]    MAIN_INIT session_id=2093169565 → 打开 DISPLAY/INPUTS
[DISPLAY] READY (auth ok), heartbeat 30000ms
[INPUTS]  READY (auth ok), heartbeat 30000ms
心跳统计  MAIN up:18 down:18 | DISPLAY up:3 down:3 | INPUTS up:3 down:3
假鼠标    1200,700 → 1230,700 → 1230,730 （30s 间隔，无断线）
```

全自动链路（21:33 实测）：`operationToken` → `instance/list(status=100)` → `instance/connect` → 协商 → `getConnectDataByToken` → CLINK 三通道 → 假鼠标，全程无人工。

### 用法

```bash
npm i ws                                   # 依赖就一个
node clink-keepalive.mjs --cookie "operationToken=Em9xR4:..." --move 60
node clink-keepalive.mjs --conn ./conn.json --move 60 --verbose --log ./hb.log
```

`--move` 假鼠标间隔（秒，默认 120）；`--verbose` 打印每次心跳；`--duration N` 跑 N 秒自停；`--host` 覆盖网关；`--dump` 保存连接信息。

### 结论

这是**唯一能做到协议级保活**的路径：`state` 接口是登录态状态查询（匿名会话 40011），CLINK 长连接才是会话语义本身。保持 MAIN/DISPLAY/INPUTS 三通道连接 + 定期鼠标输入，服务端视角就是一个"正在使用"的客户端。

服务器 1 小时空闲判定看不到源码，不能保证 100% 不被回收，这是当前能做到的最强保活形态。

## 七、纯宿主机保活：不需要 guest-keepalive.ps1

结论：**可以。** 云电脑里的输入不需要自己造，CLINK 的 INPUTS 通道本身就是"真实输入"的投递路径——它是桌面 agent 收下客户端的输入消息后注入 guest OS 的，和你在网页里拖鼠标是同一条链路，VM 里看到的和自己的键鼠没有区别。

### 实测证据（2026-11-16 21:45 CST）

```
[MAIN]    MAIN_INIT 鼠标模式=CLIENT(位置) supported=3
[INPUTS]  READY (auth ok)
[stats]   鼠标发送 8 / 服务端 ACK 2      ← 服务端每 4 条输入回一次 MOUSE_MOTION_ACK
[stats]   鼠标发送 9 / 服务端 ACK 2
```

`MOUSE_MOTION_ACK` 是 desktop agent **处理完输入**的回执（源码 `CLINK_INPUT_MOTION_ACK_BUNCH=4`，每 4 条回一次）。有 ACK 就说明输入真的进了 guest，不是自欺欺人。

### 客户端行为

| 项 | 实现 |
|---|---|
| 消息类型 | 按 `MAIN_INIT.current_mouse_mode` 选：2=CLIENT → `MOUSE_POSITION(112)`；1=SERVER → `MOUSE_MOTION(111)`（实测两种都被 ACK） |
| 载荷 | `x u32, y u32, buttons u16, display_id u8`，共 11 字节 |
| 节奏 | 每 `--move` 秒连发 4 条、间隔 250ms，在右下角 60px 画小方框（不点击，避免误触桌面 UI） |
| 坐标 | 默认 (1180,680) 附近；分辨率不同就用 `--move` 配合调整或改脚本里的基准点 |
| 实测 | `--conn conn.json --move 12` → 50 秒稳定，ACK 数与发送数严格按 4:1 对上 |

```bash
node clink-keepalive.mjs --cookie "operationToken=..." --move 30 --verbose
```

### 与 guest 脚本的对比

| | guest-keepalive.ps1 | CLINK INPUTS（本方案） |
|---|---|---|
| 运行位置 | 云电脑内部 | 宿主机 |
| 前提 | 要能登入 guest、要有交互式会话 | 只要 CLINK 连得上 |
| 登录界面/锁屏时 | 注入可能被拦 | 由 agent 注入，不受前端会话影响 |
| 维护成本 | 每台云电脑装一次计划任务 | 一个常驻进程，随启动自动重建 |

建议：**默认用 CLINK INPUTS**，`guest-keepalive.ps1` 留作 agent 异常时的兜底。

## 八、多账号保活 Web 控制台

把 CLI 封装成了可多账号并行的 Web 应用，纯 `node:http`，无框架依赖（只用 `ws`）。

```bash
npm i ws
node keepalive/web/server.mjs --port 8787            # 默认 127.0.0.1:8787
```

打开 http://127.0.0.1:8787 ，粘贴 `operationToken` 点“添加并启动”即可。每个账号独立 worker，独立 CLINK 三通道、独立心跳与假鼠标。

### 代码结构

| 文件 | 作用 |
|---|---|
| `clink-core.mjs` | 协议核心：二进制工具、SPICE 票据、`ClinkChannel` 状态机、LOGIN_INFO 序列化 |
| `clink-worker.mjs` | 单账号 worker：`fetchConn` → 三通道 → 心跳/鼠标 → 自愈重连，`EventEmitter` 输出日志与状态 |
| `clink-keepalive.mjs` | CLI 薄封装（`--cookie --move --duration`） |
| `web/server.mjs` | HTTP 服务 + JSON API + 静态页 |
| `web/public/*` | 控制台前端（2 秒轮询） |

### API

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/accounts` | 全部账号快照（状态/实例/通道/心跳/输入/日志尾 120 行） |
| POST | `/api/accounts` | `{name,cookie,moveSec}` 新增并启动 |
| PATCH | `/api/accounts/:id` | 改名/换 cookie/改间隔/启停开关 |
| DELETE | `/api/accounts/:id` | 删除并停止 |
| POST | `/api/accounts/:id/start\|stop\|check` | 启动 / 停止 / 立即查实例状态 |

### 实测（2026-11-16 23:03 CST）

```
POST /api/accounts {name:"主账号"}  → 200 {ok:true,id:...}
GET  /api/accounts                 → state=running, instance=100,
                                     MAIN/DISPLAY/INPUTS 全 ready,
                                     心跳 10/1/1，输入 4 / ACK 1
POST .../check                     → {"status":100}
坏 cookie 账号                      → state=error「instance/list 失败 4001」，主账号不受影响
stop → stopped（通道清空）；start → 三通道重新 ready
```

多账号隔离已用“一个正常 + 一个坏 cookie”验证：坏账号进 error 并 60 秒重试，不影响其他 worker。

### 注意

- 账号文件 `web/data/accounts.json` 以 `0600` 保存，**里面是明文的 operationToken**，别提交到仓库；
- 默认只监听 `127.0.0.1`；改 `--host 0.0.0.0` 前先确认网络边界，接口本身没有鉴权；
- `operationToken` 约 29 天过期，过期后账号会进 error 并持续重试，换一条新 token（PATCH 或删除重建）即可；
- 重启服务会自动拉起 `enabled=true` 的账号。

### 控制台改版（浅色 + 交互重构，2026-11-17）

按 `ui-ux-pro-max` 的推荐重做了视觉与交互：

| 维度 | v1（深色） | v2（浅色） |
|---|---|---|
| 配色 | 深色面板 + 霓虹绿 | `#F8FAFC` 底 + `#FFFFFF` 卡 + `#1E40AF` 主色 + `#D97706` 强调（对比度均 ≥4.5:1） |
| 字体 | 系统字体 | Fira Sans（正文）+ Fira Code（数字/日志），带系统字体兜底 |
| 状态表达 | 文字徽章 | 健康度语义（健康/连接中/降级/异常/已停止）+ 三通道方块指示 |
| 行操作 | 5 个平铺按钮 | 主操作（启动/停止）+ 两个图标按钮，带 aria-label；删除收进详情 |
| 详情 | 表格内嵌日志 | 右侧抽屉：指标、Cookie（默认掩码，可显示/复制）、参数编辑、日志尾随 |
| 反馈 | 原生 alert/confirm | Toast（成功/失败）+ 自定义确认框 + 按钮内联 spinner |
| 重绘 | 每 2 秒整表 innerHTML | 键控增量更新，DOM 复用、日志不闪、输入框不丢焦点 |
| 批量操作 | 逐个 await 串行 | `Promise.all` 并行，结束只刷新一次并汇总成败 |
| 空/加载态 | 无 | 骨架屏 + 空状态引导 |
| 窄屏 | 横向溢出 | 390px 无溢出，行转卡片，指标收进抽屉 |

实测（CDP 驱动真实点击）：

```
点击行 → 抽屉打开，标题=主账号，日志 14 行
抽屉内输入 77，等 4.5s（两个轮询周期）→ 值仍为 77，焦点保留
查状态 → Toast「主账号 · 查询状态完成」
删除 → 自定义确认框弹出；Esc 关闭抽屉
390px 设备仿真 → scrollWidth 390 = clientWidth，无溢出元素
3 账号「全部启动」→ 插桩计数 max=3（三个 /start 同时在途），串行应为 1
```

截图：`web/console-light.png`（桌面）、`web/shot-drawer.png`（抽屉）、`web/shot-mobile.png`（窄屏）。

### 被踢保护：30 分钟退避（2026-11-17）

多个客户端不能同时接管同一台云电脑。你手动打开桌面时，服务端会把我们的 CLINK 连接踢掉；如果立刻重连，就会反过来把你顶下线。所以：

| 事件 | 判定 | 行为 |
|---|---|---|
| 服务端关闭 MAIN（close 1000/1001/1005 或无状态码） | 被接管 | `paused`：**等 30 分钟**再重连 |
| MAIN 认证被拒（code 7/8） | 有人在用 | `paused`：等 30 分钟 |
| 收到 `CLINK_MSG_MAIN_CLIENT_OFFLINE(119)` | 明确被接管 | `paused`：等 30 分钟 |
| 异常断开（1006，TCP 层） | 网络问题 | `error`：15s→30→60→120→240→300s 指数退避 |
| cookie 失效 / 取连接信息失败 | 凭据问题 | `error`：60s 后重试 |

等待期间不会发起任何连接，界面上显示：

```
健康列：等待重连        时长列：29m58s 后重连（每秒递减）
主按钮：立即重连        抽屉：下次重连 + 「被踢等待(秒)」可改
```

手动「立即重连」随时可覆盖退避（`POST /api/accounts/:id/reconnect`），不改那些语义。

可配置：账号字段 `kickWaitSec`（默认 1800，0 表示不等待），UI 抽屉里、`PATCH /api/accounts/:id`、CLI `--kick-wait` 都能设。

实测（worker 层真实断开）：

```
正常关闭 MAIN(1000) → state=paused，倒计时 7s（设 kickWaitSec=8）
9 秒后 → 自动重连 #1，state=running，三通道 on,on,on
异常断开 terminate(1006) → state=error，退避 15s，netFailures=1
```

浏览器侧（伪造 paused 快照）：
```
健康=等待重连 · 时长=27m58s 后重连（2.2s 后变 27m55s，倒计时在走）
抽屉：下次重连「27m57s 后自动重连（被踢后避免顶掉手动会话）」· 被踢等待=1800 · 按钮=立即重连
```

## 九、应用内云电脑桌面（可操作）

控制台直接内嵌官方桌面客户端，不是自己解码画面——显示和输入都交给官方页面，鼠标键盘原生可用。

### 怎么用

- 行内 **显示器图标** 或抽屉里的「打开桌面」→ 全屏桌面视图；
- 顶栏：账号名、连接状态、重载 / 新窗口打开 / 关闭桌面；
- 关闭后 **4 秒**自动恢复保活（等官方客户端释放会话）。

### 会话让位逻辑

打开桌面时，如果保活正在跑，会先 `POST /stop` 主动让出，避免两边抢会话被互相踢：

```
保活运行 → 打开桌面 → 保活 stopped（让位）
      → 操作桌面 …
      → 关闭桌面 → 4s 后自动 /start → running，三通道恢复
```

如果桌面不是从这里关的（比如浏览器崩了），保活保持 stopped，点「启动」即可；只有被服务端踢掉才走 30 分钟退避——两条路径互不干扰。

### 实测（2026-11-17 00:15 CST）

```
点击桌面图标 → overlay 打开，iframe 载入 pc.ctyun.cn/#/fullview?token=…
+15s          → 「已连接 · 可直接操作」，Windows 桌面完整渲染
截图字节对比   → 474KB → 249KB（画面变化）
CDP 双击「此电脑」(40,95) → 云电脑内真的打开了资源管理器（C: 119GB / D: 19.9GB）
关闭桌面      → 4s 后 connecting → running，三通道 111
```

说明：用的是**官方 Web 客户端**，协议、编解码、输入都由厂商页面负责，我们只做入口与生命周期管理；代价是需要浏览器能访问 `pc.ctyun.cn`（内网/离线环境不可用）。

### 表格布局（全宽，2026-11-17）

- 去掉 `max-width:1400px`，PC 端表格横向铺满；
- 列宽重排：时长 132px、操作 200px（4 个控件不再挤压），账号列用 `1.7fr` 吸收剩余宽度；
- 901–1180px 隐藏心跳列（信息可在抽屉看），其余列收窄，1024/950 均无裁切；
- 健康度加入 90 秒宽限：DISPLAY 被服务端每 5 分钟 idle 关闭、3 秒内自动重连，不再闪“降级”。
## 十、管理员鉴权

控制台现在需要登录才能用，实现零依赖（`node:crypto` 的 scrypt + HMAC）。

| 机制 | 说明 |
|---|---|
| 口令存储 | `scrypt(N=16384,r=8,p=1)` + 16 字节盐，存 `web/data/auth.json`（0600），不落明文 |
| 会话 | `ka_sess` Cookie = `base64url(payload).HMAC-SHA256`，HttpOnly + SameSite=Lax + 7 天；密钥随账号存 |
| 登录限流 | 同一 IP 连续 5 次失败锁 5 分钟，返回 429 + `retryAfter` |
| CSRF | 所有非 GET 请求校验 `Origin` 与 Host 一致，不一致 403 |
| 首次初始化 | 无口令时 `/login` 显示“设置口令”，且**只允许服务器本机**（127.0.0.1/::1）提交 |
| 访问控制 | `/` 未登录 302 → `/login`；所有 `/api/*` 未登录 401；静态资源不含敏感数据，仍可公开 |

接口：`GET /api/auth/me`、`POST /api/auth/setup|login|logout|password`。

启动方式：

```bash
node web/server.mjs --port 8787 --password '你的口令'   # 首次写入 auth.json
node web/server.mjs --port 8787                        # 之后读 auth.json，无需再传
```

口令可随时在界面右上角齿轮里改，或 `POST /api/auth/password {old,next}`。

实测（2026-11-17 10:08 CST）：

```
匿名 GET /            → 302 /login
匿名 GET /api/accounts → 401 {error:unauthorized}
错误口令 ×5            → remaining 4/3/2/1/0，第 6 次 429 retryAfter=300
正确口令               → 200，Set-Cookie HttpOnly + SameSite=Lax + Max-Age=604800
带 Cookie 访问 API      → 200
改密：原口令错 → 401；正确 → 200；旧口令失效、新口令可登录；已改回
```

顺带修了一个通用 bug：`.field{display:flex}` 会覆盖 `hidden` 属性，导致“确认口令”在已初始化时也显示——已加全局 `[hidden]{display:none !important}`。
## 四、验证情况

| 项 | 状态 |
|---|---|
| `guest-keepalive.ps1` | **已实跑**：本机跑 6s，日志写入 `2026-11-16T20:48:29 ok` |
| `ctyun-api.mjs` / `probe-protocol.mjs` | **已对线上实跑**：协商 + 加密 + 签名链路全部打通（见上表） |
| `state-heartbeat.mjs` | **已实跑**：过期 token → `58100 → 退出码 2`；成功路径需 ctyun 登录态，未验证 |
| `clink-keepalive.mjs` | **已实跑**：全自动 cookie→connect→CLINK 三通道；INPUTS 输入获 MOUSE_MOTION_ACK 回执（4:1） |
| `web/server.mjs` + 控制台 | **已实跑**：新增/启动/停止/查状态/删除、多账号隔离、自动拉起，页面截图见 `web/console.png` |
| `watchdog.console.js` | 仅 `node --check` 语法通过，未对线上账号执行 |
| `desktop-keepalive.mjs` | 仅 `node --check` 语法通过，未连过真实桌面（需要有效 connectURL） |
| CLINK WS 复刻 | **已实跑**：三通道 auth=0、MAIN_INIT、心跳往返 18/18、假鼠标，95 秒无断线 |

## 五、风险

- 免费版（套餐：免费版，3 并发，6091 积分）对云电脑占用有配额，长时间保活可能计费或触发风控；服务端若把"只有输入、没有任务"也算空闲，A 也拦不住。
- `connect` 的 token 会过期，任何长跑方案都必须能重新 `connect`（这就是 C 的作用）。
- 输入注入依赖交互式会话存在；云电脑若被强制关机，A/B 都失效，只能靠 C 拉起。
- `ctyun-api.mjs` 里的签名/加密是照 `main.1fb514.js` 当前版本实现的，客户端一升级（版本号 `204000200`）就可能失效，脚本会以业务错误码形式暴露出来。
