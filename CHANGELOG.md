# 更新记录

## 1.3.3 — 2026-12-26

**修 1.3.2 的「越修越坏」：灌回 profile 之前必须先验证那把凭据还是好的。**

- 实机复现：把宿主 `sid` 改坏后请求 → 自愈把**这把坏 Cookie** 灌进 profile → 覆盖掉 profile 里原本
  还能用的会话 → 之后再怎么自愈都只有坏会话（缓存也没写出来，chat 直接 401）。
- 现在 `refreshSession()` 只在「profile 读不到会话 **且** 宿主凭据自己还能通过 `/api/user/getUser`」
  时才灌 profile；凭据已被站点拒绝就老实返回 null（照旧报登录失效），绝不拿它覆盖 profile。
- 全量 **277/277**，`scripts/check.mjs` 71/0。

## 1.3.2 — 2026-12-26

**自愈补两个洞：chat 那条原始 fetch 不吃 401 重试，本地缓存也没做同源校验。**

- **chat 401**：`/chat/completions` 走原始 fetch，不经 `http.request`，所以 1.3.1 换出来的新会话
  传不到 chat。现在这条路径也挂 healer：401 → 换会话 → 用新 Cookie 重发一次，换不动才如实报
  「登录已失效」。（实测 `provider test` 的 401 就出在这条路径上。）
- **缓存同源**：`ddesign-session.json` 记下「这份缓存是从哪把宿主 Cookie 换来的」指纹（`from`）。
  宿主凭据换了（重新登录 / 换号）指纹对不上就自动作废，不会拿旧会话顶新账号；宿主凭据没带账号 id
  时不再盲用缓存顶替（实测本机 `plugin-auth.json` 的 ddesign 条目就没有 metadata → 指纹才是可靠判据）。
- 全量 **276/276**，`scripts/check.mjs` 71/0。

## 1.3.1 — 2026-12-26

**修 1.3.0 的自愈在 Windows 上根本起不来浏览器，并补上「凭据灌回 profile」的免扫码迁移。**

- **起不来**：Chrome 启动器会先退出、真正的浏览器进程继续跑。1.3.0 把「子进程退出」当失败，
  `profileSession()` 204ms 就返回 null（实测）。改成「退出了且 3 秒内没写出 `DevToolsActivePort`」才判失败。
- **锁死**：只 `taskkill` 我们 spawn 的 pid 不够 —— Chrome 会派生 crashpad / gpu / network / renderer，
  它们继续握着 profile 锁，下一次启动就起不来（实测把 profile 分裂成两份）。现在先 CDP `Browser.close`
  优雅关，再按 profile 路径清残留；收尾后残留进程 0。
- **迁移**：新增 `profileSeed()`。profile 里没有活着的会话时（首次安装 / profile 被删 / 会话先过期），
  把宿主凭据里的 Cookie 逐条 `Network.setCookie` 灌回 profile 再读一次 —— 老用户不用重新扫码。
  `refreshSession()` 串上这一步，灌不回去才退回「需要重新登录」。
- **实测**：灌入 8 条 → `profileSession()` 读回 958 字符会话 → 站点 `/api/user/getUser` 200
  `WFuLAn52LD`。全量 **275/275**，`scripts/check.mjs` 71/0。

## 1.3.0 — 2026-12-26

**登录态自愈：持久浏览器 profile + 本地会话缓存 + 401 静默换会话重试一次。**

- **现象**：1.2.9 之后仍然「用一阵就 401 登录已失效」，重新登录一次只撑约 5 小时。
- **先排除错方向（实测 4 个接口）**：站点 API 根本不下发 Cookie —— `/api/user/getUser`、
  `/api/point/getPoint`、`/api/point/queryPointTaskNew`、`/api/user/getUserHomePage` 的响应
  `set-cookie` 都是 **0 条**。所以「认领 Set-Cookie 回写凭据」这条路不存在。
- **真因**：`browser-login` 每次用 `mkdtempSync` 的临时 profile、登录成功即删除。宿主凭据里那份
  Cookie 一旦成孤儿就再没有源头可续；而站点会话本身很稳（持久 profile 里 sid 到期约一个月、
  tfstk 半年，6 小时 26 次读取值不变）。
- **修**：
  - `src/browser-login.mjs`：profile 持久化到 `~/.config/magpie/ddesign-profile`，登录成功后保留；
    `DDESIGN_PROFILE` 改位置，`DDESIGN_KEEP_PROFILE=0` 回到「临时 profile、用完即删」。新增
    `profileSession()`：用同一 profile 无头读一次当前会话，不弹窗、不需要扫码。
  - `src/session.mjs`（新）：校验通过的会话落 `~/.config/magpie/ddesign-session.json`（带 userId、
    12h 信任期、原子写）；`runtimeCredential()` 让请求优先用缓存里更新的那份 Cookie（换号不串号）；
    `healRuntime()` 刷新单飞 + 冷却（默认 60s，`DDESIGN_HEAL_COOLDOWN_MS` 可调，`DDESIGN_HEAL=0` 关闭）。
  - `src/http.mjs`：`request()` 遇 401 换会话重试**一次**（401 说明请求未被执行，POST 也安全）；
    换不动则保留原来的 401 语义，不把登录失效伪装成网络故障。
  - `src/auth.mjs` / `src/usage.mjs` / `src/hooks.mjs`：凭据构造统一走 `runtimeCredential()`。
- **回归**：新增 `tests/session.test.mjs`（缓存优先/过期回退/换号不串号/401 重试一次/healer 抛错
  不污染原错误/冷却/单飞/profile 缺失不拉浏览器/匿名不算成功/开关生效）；全量 **272/272**，
  `scripts/check.mjs` **71/0**。

## 1.2.9 — 2026-12-26

**修复「堆豆余额为 0 时全模型报 502 · 堆友返回了空回复」，把欠费正确报成 402 余额不足。**

- **现象（2026-12-26 00:2x 活体）**：`magpie provider test ddesign` 与网关 `ddesign/qwen4-max` 全部
  `✗ 502 · 堆友返回了空回复（模型没有输出内容），可以重试一次`；`magpie quota refresh ddesign` 与
  `/api/point/*` 全部正常（个人版、堆豆 0、任务 4/6），看起来像「模型不回话」。
- **真因（绕过插件直打上游确认）**：网页 Cookie 渠道的 chat 从 2026-12-24 23:24 起按 token 扣堆豆；
  余额为 0 时上游回的是站点自己的 SSE 错误帧：
  ```
  event: error
  data: {"type":"error","errorCode":"POINT_INSUFFICIENT_BALANCE","content":"堆豆不足，请充值后再试"}
  ```
  这帧既没有 `error` 对象也没有 `success` 字段（正文在 `content`），1.2.8 的 `upstreamErrorFromText`
  只认 `error` / `success:false` / 可判码 → 判定「不是错误信封」→ 落到「没有 choices → 空回复」分支 → 502。
- **修（信封）**：`envelopeError` 增认 `{type:"error", errorCode, content}`（`errorFrame`）并从 `content`
  取正文；`embeddedErrorOf` 同步（上游把同类错误塞进 assistant 正文时也能认）。
- **修（语义）**：`QUOTA_CODES` 增加 `POINT_INSUFFICIENT_BALANCE`；`classifyUpstreamFailure` 对该码直给
  **402 + credit:exhausted**（不是 429：429 会被宿主按额度锁 30 分钟，充值或签到后仍要等；402 无 retry-after，
  补上堆豆立刻可用）。文案「堆豆不足」由 `chatErrorResponse` 补成「堆豆不足（余额不足，请充值或明天再试）」。
- **回归**：新增 `tests/point-balance.test.mjs` 8 例（分类 / 信封 / 无可判码 error 帧 / 非额度帧不误标 /
  经济档选模帧仍 400 / 正常内容帧不误伤 / loader 流式与非流式都回 402）；全量 **257/257**、`scripts/check.mjs` **71/0**。
  变异验证：回退 `errorFrame` → 2 红；关掉 402 映射 → 4 红；恢复全绿。
- **注**：修完不代表能出字——余额 0 时上游照样拒，只是宿主会显示「402 余额不足」而不是「502 空回复」。
  补齐堆豆的方式：每日签到 80（当天 00:0x 过期，必须当天用）、任务奖励、或充值。

## 1.2.8 — 2026-12-25

**修复「插件测试成功、路由里一直 502 · 10 分钟后恢复」——经济档渠道的单次请求只有约 64K token 预算。**

- **定位（活体二分，2026-12-25 05:5x）**：`usage.jsonl` 里 dsh 的真实回合（`req: group/45`）两条错误：
  `qwen4-max` → 「输入与输出 token 总上限超过限制」；`gpt-6.1-sol` → 「max_completion_tokens 超过允许范围」。
  直连上游受控测试（经济档实际模型 `qwen3.8-max`，maxContext 990998 / maxOutput 65536）：
  - `input_tokens + max_completion_tokens <= 65536`：`in=25067 + mct=32768` → 200；`in=66 + mct=65535` → 拒（「总上限」）；
  - `max_completion_tokens > 65536`（65537/128000）→「超过允许范围」；
  - 输入再大（30 万字符）→「消息内容超过 token 上限」。
  ⇒ 不是账号、不是路由、不是 1.2.7 回归：插件按静态表上报 qwen4-max `output=65536`、gpt-6.1-sol `output=128000`，
  宿主照此发输出预算，而经济档实际只给 65536 的**输入+输出总预算**，于是每个真回合都被拒；
  插件又把这两条归成 502，宿主按 5xx 冷却 10 分钟 → 表现为「测试成功但一直限速」。
- **修（上报能力）**：`src/context.mjs` 新增 `ECONOMY_TOTAL_TOKENS=65536` / `ECONOMY_INPUT_TOKENS=57344` / `ECONOMY_OUTPUT_TOKENS=8192`；
  `src/hooks.mjs` 的 config 与 provider.models 两处文本模型 `limit` 都收敛到该预算（57,344 上下文 + 8,192 输出），
  宿主才会先压缩上下文，而不是发一个必被拒的请求。
- **修（请求侧兜底）**：loader 把 `max_completion_tokens` / `max_tokens` 钳到 8,192；上游仍报预算类错误时降到 4,096 重试一次。
- **修（错误语义）**：`isContextLimitRejection()` 识别三条预算文案，`classifyUpstreamFailure` 归 `request` → **400 invalid_request_error**（不 502、不冷却、不带 retry-after），文案说明「单次约 64K token 预算，请压缩对话」。
- **回归**：新增 `tests/context-budget.test.mjs` 5 例；`tests/audit24.test.mjs` 的 limit 断言同步为收敛后的值；全量 **249/249**、`scripts/check.mjs` **71/0**。
- **注意**：上游按 token 扣堆豆，大输入会消耗更多堆豆（余额不足时上游回「堆豆不足，请充值后再试」，属账号额度非插件故障）。

## 1.2.7 — 2026-12-25

**修复「qwen4-max 通过 OpenAI 协议没有响应：502 · 此接口由服务端选模，请移除 model 和 modelId 参数」。**

- **定位（活体证据）**：2026-12-25 00:39 起，`d.design/api/agent/v1/chat/completions` 对带 `model` / `modelId` 的请求一律回
  `HTTP 200 + event:error` + `{"success":false,"errorCode":"CHAT_MODEL_NOT_ALLOWED","message":"此接口由服务端选模，请移除 model 和 modelId 参数"}`；
  同一凭据、同一 URL、不带 `model` 的最小请求正常出字，服务端选定 `qwen3.8-max`。
  站内 agent SDK（`adic-next`）的 `usesChannelEconomyChat()` 对 `channelCode=DDESIGN/DDESIGN_PRO`（网页 Cookie 会话）同样会
  `delete body.model/modelId`，并 warn「当前渠道由服务端选择经济档，已忽略 model 和 modelId」——**这是上游渠道策略改版，不是登录、堆豆额度或插件路由故障**。
- **修（加载器）**：识别 `CHAT_MODEL_NOT_ALLOWED` / 「服务端选模」后，剥掉 `model`/`modelId` 重发一次（首个请求被上游立即拒绝、未生成内容、不计费），
  起逐账号记忆（30 分钟 TTL）：之后同账号直接按服务端选模发送，不再每次白撞；上游恢复客户端选模后记忆自然过期，自动回到按模型路由。
- **修（真实性）**：非流式与聚合流式的响应 `model` 以上游实际选用的模型为准（实测 `qwen3.8-max`），不再用请求名覆盖；
  响应带 `x-ddesign-model-source: server`、`x-ddesign-requested-model`、`x-ddesign-served-model` 三个诊断头。
- **修（错误 IR）**：`upstreamErrorFromText` 采集错误帧的 `errorCode` 字段（旧代码只认 `code`/`status`，导致该错误被当通用 502）；
  `classifyUpstreamFailure` 新增 `channel_economy` → 400 + 中性文案（不含余额/额度词），即使重发也失败也不会被宿主当上游故障退避或误判欠费。
- **回归**：新增 `tests/channel-economy.test.mjs` 4 例（非流式剥 model 重发 / 记忆生效只发一次 / 流式不穿透成 502 / 普通错误不误重发）；
  全量 **244/244**，`scripts/check.mjs` **71/0**。
- **活体**：修复后用真实凭据直连源码 loader，`ddesign/qwen4-max` 非流式 200（3.2s，`model: qwen3.8-max`，正文「正常」）、流式 200（2.4s，SSE 全流到 `[DONE]`）。

## 1.2.6 — 2026-12-24

**批量修复 P1/P2/P3：显示语义、模型校验、错误分类、媒体参数、cost、并发与装机探测。**

- **P1 显示**：今日到期从「80 个今天到期」改为「80 堆豆」；刷新动作同步；堆豆窗口显示「钱包余额」并注明上游场景额度独立；积分消耗改为「近 30 天已花」。
- **P1 模型校验**：`modelKnown` 不再放行任意 32 位 hex，只认媒体表内 publicId；未知 ID 404，避免白跑上游。
- **P1 错误分类**：新增 `classifyUpstreamFailure()`，解析 `businessCode:`/数字码/模型码/额度码/通道信号，输出结构化 `kind/status/credit`；`CE-*`/`PL-*`→404、`rate_limit_exceeded`/场景额度→429 且不打 credit、真实堆豆不足→429/402 + credit、未知业务码→502。`errorResponse` 也把场景额度统一成中性 429。
- **P1 provider test**：`config.provider.ddesign.testPicks` 优先 `qwen4-max`/`gpt-6.1-sol`，避免宿主默认撞免费视频模型；新增 `scripts/verify-provider.mjs` 用显式 qwen4-max 探测，并区分「上游 429」与「模型选择 500」。
- **P2 媒体**：`enableAudio`/`enableMultiShots` 透传布尔值；图片 `response_format:"b64_json"` 支持下载后 base64（32MB 上限）；视频 b64 与图片 `mask` 显式 400 `UNSUPPORTED_PARAM`，不再静默丢弃。
- **P2 cost**：文本模型 `costIn/costOut` 映射为宿主 `cost: {input, output}`；媒体不伪造 cost。
- **P3 并发**：默认仍 `maxConcurrency: 1`，新增 `DDESIGN_MAX_CONCURRENCY` 显式 opt-in（默认安全，不静默放大）。
- **P3 重载竞态**：`verify-provider.mjs` 先等待 provider 出现在 `magpie providers`，再显式探测，避免刚重载时模型目录未刷新导致假 500。
- **回归**：新增 `tests/plugin-improvements.test.mjs` 7 例；全量 240/240，`scripts/check.mjs` 71/0；含 `cost`/`testPicks`/b64/mask/并发/分类断言。

## 1.2.5 — 2026-12-24

**修正 1.2.4 文案仍触发宿主「429 余额不足」显示与 30 分钟锁定的问题。**

- 1.2.4 已把上游场景额度耗尽归一成 `429 + retry-after: 60` 且不打 `credit: exhausted`，但给宿主的错误文案含「非堆豆余额不足」（上游原文还含「总额度已消耗完」）；宿主对 429 文案做余额/额度关键词分类，界面仍显示 `429 余额不足 · 30 分钟后恢复`。
- **修**：`chatErrorResponse` 对判定为场景额度耗尽的响应，给宿主的消息改为中性描述「堆友上游场景通道资源耗尽（Nano banana pro / ideaLAB）；这是上游通道侧限制，可稍后重试或联系 ideaLAB 平台」，完全不含 `余额|欠费|充值|额度|堆豆不足|credit|balance|quota`；`429 + retry-after: 60` 与 `credit:false` 不变。
- **回归**：`tests/scene-quota.test.mjs` 增加宿主关键词排除断言；全量 233/233、`scripts/check.mjs` 71/0。

## 1.2.4 — 2026-12-24

**修正上游「Nano banana pro 场景总额度已消耗完」被当通用 502、宿主锁 10 分钟的问题。**

- **定位**：2026-12-23 23:20 起，d.design `/api/agent/v1/chat/completions` 在 HTTP 200 内回
  `data:{"error":{"message":"businessCode: Nano banana pro该场景总额度已消耗完，请联系ideaLAB平台","type":"invalid_request_error"},"type":"error"}`（非流式是 `{"code":"IRC-001","success":false,...}`）。
  与插件版本无关：1.2.3 装机后 09:17–22:54 连续 169 次 200，23:20 才突然开始；最小请求体、代理与直连、qwen4-max / gpt-6.1-sol、流式与非流式全部同样报错；
  `/api/user/getUser`、`/api/point/getPoint` 仍 200（余额 180 堆豆），登录态健康。
- **修（错误语义）**：`isSceneQuotaExhausted` 识别「总额度已消耗完 / 场景总额度」并纳入 `RATE_LIMIT_SIGNALS`；
  `upstreamErrorFromText` 把这类上游场景额度耗尽归一成 **429 + `retry-after: 60` + `rate_limit_error`**，不改 `credit: exhausted`，
  文案明确「堆友上游场景额度耗尽，非堆豆余额不足；可稍后重试或联系 ideaLAB 平台」。
  宿主从「502 失败 · 10 分钟后恢复」变为 1 分钟级退避，不再误判余额不足或登录失效。
- **回归**：新增 `tests/scene-quota.test.mjs` 5 例（流式 SSE / 非流式 IRC-001 / loader 双路径 / 普通 502 与真实堆豆不足不误伤）；
  变异关闭场景额度分支 → 3 例转红，恢复全绿。全量 `node --test` **233/233**，`scripts/check.mjs` **71/0**。

## 1.2.3 — 2026-12-23

**CI 升级到 node24 运行时的 action 新版（无插件代码改动）。**

- `actions/checkout` v4 → v7（最新 v7.0.1），`actions/setup-node` v4 → v7（最新 v7.2.0）；两者均以 node24 为运行时，消除 "Node.js 20 is deprecated" 注解。
- 输入参数不变：`node-version` 仍为 22 / 24 矩阵，步骤仍为 `node --test tests/*.test.mjs`、`node scripts/check.mjs`、编码扫描。

## 1.2.2 — 2026-12-22

**修复 Node 22 下参考图下载超时永不触发（1.2.1 首次 CI 的 Node 22 矩阵暴露，Node 24 通过）。**

- `src/asset.mjs` `bytesOf`：改用自建 `AbortController` + ref 住的 `setTimeout`。`AbortSignal.timeout` 的定时器在 Node 22 是 unref 的，当 fetch 桩或连接不持有事件循环句柄时事件循环先退出、超时永不触发，请求被永久挂起（测试报 `Promise resolution is still pending but the event loop has already resolved`）。
- 超时现在覆盖到响应体读取结束（读取阶段被中止同样映射为 `TIMEOUT`，外部 signal 取消映射为 `ABORTED`），`finally` 里 `clearTimeout` 不留悬挂定时器。
- 插件对外行为不变；Node 24 本地 228 条测试与 71 项自检通过，Node 22 / 24 CI 复核。

## 1.2.1 — 2026-12-22

**启用 GitHub Actions CI（无插件代码改动）。**

- `.github/workflows/check.yml`：每次 push / PR 在 Node 22 与 24 上跑 `node --test tests/*.test.mjs`、`node scripts/check.mjs` 与编码扫描（U+FFFD/控制字符）。
- README 安装 pin 与验证命令更新到 `v1.2.1`。

## 1.2.0 — 2026-12-22

**全量审计（audit-24：D1–D28 / O1–O10）修复 + 发布工程。** 测试 210 → 228 条，自检 71 项全过。

### 正确性 / 计费安全

- **D1 已提交任务不再误报可重试失败**：`waitForTask` 轮询瞬时故障在预算内重试并退避（2.5s → 10s，长任务约 300 次 → 约 100 次）；持续失败报 `504 TASK_PENDING`，`TASK_TIMEOUT`/`TASK_FAILED`/`TASK_PENDING` 错误体带 `task_id`（publicId）。
- **D2 过期扣除不再算「已花」**：`spendSummary` 把 `POINT_EXPIRE_DEDUCT` 等过期/失效类负向流水单独记账（`expired`），用量卡片单列「过期扣除」窗口，`spend` 动作同时返回余额与过期额。
- **D5 用户取消 → 499 cancelled**：`errorResponse` 识别 `AbortError`，chat 路径 `signal.aborted` 优先于上游故障；不再把取消报成 502/503。
- **D6 未登录 loader 返回显式 401**（`sign_in_required` + `x-magpie-sign-in: expired`），不再返回 `{}`。
- **D8 `stream` 缺省即非流式**（OpenAI 契约）；解析不出 JSON 体时保持旧默认。
- **D10 张数向下取整**：`pickCount` 2.7 张 → 2 张，不再四舍五入多扣一张。
- **D11/O2 按站点每模型上传规则拦截**：从媒体目录 `modelConstraints` 解析 image/video 的 formats / maxSizeMb / maxCount，在 `assetCreate` 之前拒绝不合规素材；`maxCount` 超限在 `checkImageInput`/`checkVideoInput` 之后立即报 `TOO_MANY_REFERENCES`。
- **D12 读取有界**：`readResponseText` 4MB、`readTextWithIdle` 4MB、参考素材单文件 64MB（流式计数，超限即 cancel），SSE preview 缓冲超 1MiB 判空回复。
- **D24 错误 IR 单一来源**：`chatErrorResponse` 迁入 `http.mjs` 与 `errorResponse` 共用欠费词表与 `RATE_LIMIT_SIGNALS`；TPM 等通道限流文案带 quota 也不打 `credit: exhausted`；`402` → `insufficient_quota` + `credit: exhausted`；所有 `429` 保留 `retry-after: 60`（O9）。
- **D24 单飞**：`usageHook` 并发合并；`claimDaily` 同账号合并为一次领取；`mediaDirectory` 失败短 TTL 30s、有界缓存 32 项、发起方独立 controller——搭车方取消不毒化共享请求、不写失败缓存。
- **D9 流水端点记忆**：`queryPointRecords` 404 后 10 分钟内排到最后，不再每次先撞 404。
- **D17 csrf 解码**：`metadata.csrf` 与 Cookie 兜底同口径 `decodeURIComponent`（坏转义回退原值）；同名 Cookie 去重保留最后一次值。
- **D16 CDP 直连**：浏览器登录读 `/json` 改用 `node:http` 回环直连（不走宿主固化代理），Cookie 去重按域更具体者优先、跳过已过期；Cookie 未变时不重复 verify（≥10s 一次）；临时 profile 清理失败在 `DDESIGN_DEBUG=1` 时打日志。
- **D26 登录校验限时**：`verifyCookie` 的 `readUser` 10s 超时、0 重试，卡片「验证中」不再挂 30s×2。
- **D19 删除死代码** `pickAllowed`。
- **D22 缓存有界**：usage/text 目录缓存 `cacheSet` 上限 32 项。
- **D14 VIP 可辨**：`vip` 且无免费次数的媒体模型展示名带 `· VIP` 后缀（`id` 不变）；`bareModelName` 统一 `apiIdOf` / `specOf` / `modelKnown` 的后缀剥离。

### 动态目录（O1）

- 新增 `src/catalog.mjs`：实时 `/api/agent/v1/models`（10 分钟 TTL / 30s 失败 TTL / 单飞）刷新已验证可用模型的上下文、输出、工具、视觉、推理；媒体目录刷新免费次数、VIP、提示词上限。
- **D3 结论修正**：对 13 个「目录里挂着但静态表不可用」的模型逐个 1-token 实测，**全部仍不可调**（CE-011 / CE-001 / PL-004），`available:false` 正确，不翻 available。`DDESIGN_DISCOVER=1` 时才做最小 chat 探测并入真回了 choices 的新模型（默认关）。
- `provider.models` 接收 `options.fetch` 注入的 fetcher；任何失败回退静态表。

### 结构与余项（D8 / D12 / D13 / D16 / D17 / D25 / O1 / O4 / O10）

- **O10 结构拆分**：`auth.mjs` 1037 行 → `auth.mjs` 465 行（登录 + chat）+ `usage.mjs` 291 行（卡片/动作/签到）+ `media-handlers.mjs` 311 行（图片/视频请求处理）；`auth.mjs` 原样重导出旧导入面，测试与 index 无需改动。
- **D16 分层 TTL**：卡片刷新余额/账号每次新鲜读；任务、到期、最近一笔、流水 5 分钟缓存（`points.mjs` 有界读缓存 32 项）；签到/领取/spend 动作后 `invalidateReadCaches` 清空。usage 单飞 + 缓存后一次刷新最多 2 个上游请求（原 6 个）。
- **O4 最近扣豆**：`lastSpend` 改为窗口内最近一笔真实消费（原限 5 分钟内，隔天看永远是「无」）。
- **D17 歧义 publicId**：视频模型裸 32 位 publicId 同时对应 V2V 与 I2V 时直接 400 `AMBIGUOUS_MODEL`，要求带 `(V2V)` / `(I2V)` 展示名，不再静默落 V2V 规格。
- **D8 退避**：GET 重试本来已尊重 `Retry-After`；429 无头时改为 1s 起指数退避（其余 300ms 起），有头按头（>5s 交还宿主）。
- **D12 SSE carry 上限**：`filterSseStream` 未终止单行 >1MiB 或单事件累计 >2MiB 即 `controller.error` 中止。
- **D11 余项**：上传规则同时解析 `maxTotalCount` / `maxTotalMb`，批量上传前按估算总量拦截。
- **O1 余项**：live `inputModalities` 含 `video` 的文本模型（如 qwen3.8-flash）动态声明 `capabilities.input.video=true`；`cost` 透传因宿主只接受有限数字而暂缓（README 已列）。
- **D13 / D14 / D25 文档化**：mask、enableAudio/enableMultiShots、response_format 列入「暂不透传」；媒体 `limit.context` 注明是提示词字符上限；`maxConcurrency=1` 与长任务 `TASK_PENDING` 语义写入 README。

### 发布工程（O8 / D20）

- 新增 `scripts/verify-release.mjs`（七项发布门）、`scripts/check-workflow.yml`（Node 22 + 24：测试、`scripts/check.mjs`、U+FFFD/控制字符编码扫描；待补 `workflow` scope 后拷入 `.github/workflows/check.yml` 启用）。
- `package.json` 1.2.0；`files` 白名单纳入 `scripts/check.mjs` 与 `tests`，不含发布核验工具。
- README 重写：安装 pin、模型目录与「暂不可用」实测表、错误语义、上传约束、卡片四按钮、已知限制。
- 新增 `tests/audit24.test.mjs` 18 例回归（含撤修复即红的变异验证）；全量 228 条测试与 71 项自检通过。

## 1.1.1 — 2026-12-16

**积分用量可追溯**：用量卡片新增「积分消耗」窗口，显示今日已花与近 30 天累计，并新增「查看积分明细」按钮（最近 10 笔流水）。

- **端点兼容**：堆豆流水先试 `POST /api/point/queryPointRecords`，失败再回退旧 `listPointRecord`；登录失效、取消、额度不足与限流不吞，避免把真实错误显示成 0 消耗。
- **口径修正**：签到的正数堆豆不计入「已花」；旧端点的负数 `count` 与新端点/生成记录的正数 `costPoint` 统一为消费金额；只统计近 30 天，过期流水不进累计。
- **来源兼容**：流水描述同时认 `actionTypeDesc` 与生成记录的 `model`；`costPoint` 也做严格数字归一化，bool/数组/空白串不伪装成金额。
- **回归**：新增 `tests/spending.test.mjs`（端点回退、签到不计入已花、明细按钮）3 例。

## 1.1.0 — 2026-12-14

**精简为纯供应商反代：移除全部 MCP 工具面。** 破坏性变更（对依赖 `balance`/`tasks`/`records`/`generating` 四个工具的调用方），故进 minor 而非 patch。基于 1.0.26（保留 BUG #535 `error_finish` 修复）。

- **动机（实测字节账）**：工具定义随**每一次**请求进 `tools` 数组。本机实测单回合上行 ≈ 210 KB，其中 tools 占 ≈ 155 KB（74%）；本插件四个只读账号工具的 JSON Schema ≈ 2.9 KB，装着就每回合付一次，与是否调用无关。反代插件应当只提供 provider，不该顺带让 agent 背一份用不上的 schema。
- **删 `tool` 出口**：`index.mjs` 去掉 `import { createTools }` 与 `tool: createTools({ fetcher })`；工厂返回值只有 `config` / `auth` / `provider`。注入 `options.fetch` 的实例同样不长工具面。
- **删 `src/tools.mjs`**（9,064 字节）与 `tests/tools.test.mjs`（14 例）。`createTools`/`pickAccount`/`readStore`/`recordsOf`/`storeDirOf`/`magpieConfigDir` 一并移除——它们只服务工具层，无其他调用方（1.0.26 新增的 `src/auth.mjs` 错误终态归一化与 `tests/error-finish.test.mjs` 均不依赖工具层，已确认零引用）。
- **能力不丢，换出口**：余额与今日到期仍由 `auth.usage` 卡片显示（「刷新堆豆」即时重取）；任务与签到状态由卡片待完成数 + 「每日签到」「领取任务与签到奖励」按钮覆盖；活动页按钮保留。`auth` 的六个钩子（methods/loader/usage/checkin/action + provider）一个没动，登录态与 `plugin-auth.json` 不受影响。
- **`points.mjs` 保持原样**：`readBalance`/`readExpiring`/`readTasks`/`findDailyTask` 仍被 `auth.mjs` 的 usage/checkin/action 调用。`readRecords` 回到「有实现有测试、生产零调用」状态（1.0.25 曾靠工具层接线），作为站点 API 包装保留并继续被 `points.test.mjs` 覆盖，不删以免动测试面。
- **自检反转**：`scripts/check.mjs` 原「hooks.tool 存在」+「四工具齐全」+「每个 tool schema 齐全」三条断言，替换为一条反向断言「hooks.tool 不存在（纯反代，不注册 MCP 工具）」，防止工具面回流。
- **新增回归**：`tests/contract.test.mjs` 加「纯反代：不注册任何 MCP 工具」，同时断言 `plugin.tool === undefined`、`"tool" in plugin === false`，并对注入 fetch 的实例再验一次。
- **文档**：README 首段与功能表改口径；「只读工具」章节重写为「不注册 MCP 工具」，附字节账与「想查什么 → 现在从哪儿看」对照表；目录树删 `src/tools.mjs`、`index.mjs` 标注「无 tool」。

## 1.0.26 — 2026-12-14

修复宿主侧「`Provider finish_reason: error_finish`」：上游把真错误包成 200 + assistant 正文 + 非标准终态，插件一路透传成假成功（KNOWN_ISSUES 陷阱 #535）。

- **修（错误终态帧被当成正常内容透传）**：d.design 的 qwen 通道在 token 配额（TPM）超限时回
  `{"choices":[{"delta":{"content":"{\"error\":{…\"code\":\"rate_limit_exceeded\"}}"},"finish_reason":"error_finish"}]}`，
  HTTP 仍是 200。插件原守卫「choices 在场且非空 = 正常内容」于是放行，宿主只认 stop/length/tool_calls，
  只能抛 `LlmError: Provider finish_reason: error_finish`——没有 retry-after、不退避、不换号，用户看到的是
  一句无从下手的通用失败。**修法**：`upstreamErrorFromText` 的 `envelopeError` 前置 `terminalErrorOf`——
  finish_reason 为 `error_finish`/`network_error`（或 `error`/`failed`/`upstream_error` 且正文确有错误 JSON）时，
  解析 `delta.content`/`message.content` 里内嵌的 `{error:{…}}` 或 `{success:false,…}` 信封，归一成插件自己的错误响应。
  错误判据仍先于内容判据，三条聊天路径（流式首块 peek、非流式、非 SSE ctype）同一口径。
- **分类不打 credit（关键）**：判定为通道级限流（`rate_limit*` / `quota exceeded` / `allocated quota` / `token-limit` / TPM / RPM / 限流）
  → **429 + retry-after: 60，但 credit 不打**；其余 → 502 + `x-magpie-sign-in: kept`。两处都不打 `credit:"exhausted"`：
  上游文案里带 "quota" 会被 CREDIT_WORDS 命中，一旦打标宿主会把**健康账号**判成欠费、排到队尾甚至停掉重试
  ——矛盾点正是「账号余额没耗尽，只是这个大请求超了通道 TPM」。为此 `chatErrorResponse` 新增 `credit:false` 开关（402 仍硬打）。
- **`content_filter` 归 400**：审核拦截是确定性拒绝，让 agent 换说法而不是当上游故障重试。
- **模糊终态值不瞎判**：只有 `error`/`failed`/`failure`/`upstream_error` 这类自证力弱的 reason 才要求正文确实解析出错误节点，
  避免把上游某个自定义的正常结束标记误判成错误；`error_finish`/`network_error` 无内嵌正文时也给 502（至少不再是 200 假成功）。
- **变异验证**：关掉 `terminalErrorOf` 调用 → 6 个新用例 fail；恢复 → 8/8。
- **回归**：`node --test` **220 通过 / 0 失败**（212→220，新增 tests/error-finish.test.mjs 8 例）；`node scripts/check.mjs` **73 / 0**。
- **真机复现**（网关 3425，ddesign/qwen4-max，308KB 大请求）：修前 200 + `finish_reason:"error_finish"` 假成功；修后 429 + `retry-after: 60`，body `{"error":{"type":"rate_limit_error","code":"rate_limited",…}}` 无 credit。

## 1.0.25 — 2026-12-12

第二十三轮：全代码三维体检（bug / 臃肿 / 功能遗漏）。audit-149 独立审计 + 主会话逐条复现，8 个 bug 全修、死代码清理、补齐 4 个只读工具（此前插件零 tool，流水查询等能力实现了却没暴露）。

- **修 A1（chat 路径 402 不打 credit 标记）**：chatErrorResponse 的 quotaHit 只认 429，402（天然欠费）漏标 credit:"exhausted"，与 errorResponse 口径漂移，宿主可能对欠费账号继续重试。**修法**：quotaHit 加 status===402；CREDIT_WORDS 从 http.mjs 导出共用，两套映射器词表不再各写一份。复现：chat 402 信封修前 credit=undefined，修后 exhausted。
- **修 A2（图片链 JSON 路径视频参考仍当图上传，上轮修漏）**：1.0.24 只拦了 multipart 视频文件，JSON 的 image:[url/base64] 视频参考照样上传下单。**修法**：uploadAsset/uploadAssets 加 accept 选项，按真实字节嗅探判类别——accept:image 拒视频、accept:video 拒图片，拒在 assetCreate 之前（零孤儿）；handleImage 全部参考上传 accept:image，handleVideo 图/视频参考分别 accept:image/video。复现：JSON image:[cdn mp4] 修前 200 且 assetCreate 收到 reference-*.mp4，修后 400 零上传。
- **修 A3（视频 size 被静默降清晰度）**：createVideo 只看显式 clarity，size:"1920x1080" 落默认 720P，README 宣称支持 size 属夸大。**修法**：新 videoClarityOf 按短边映射 480P/720P/1080P（图片 clarityOf 用长边推 1K/2K/4K，不能复用），显式 clarity 仍优先。复现：1920x1080 修前 clarity=720P，修后 1080P。
- **修 A4（AVIF 带 .png 文件名穿透上传链）**：namedExt 非 bin 时跳过嗅探，AVIF 改名 pic.png 直传站点必废。**修法**：sniffExt 认出 avif 时无条件优先拒收（UNSUPPORTED_MEDIA 400），multipart 与 URL/base64 同口径。
- **修 A5（multipart 重复文件重复上传）**：filesToSources 不去重，同字节两张图传两次扣两次素材。**修法**：按 sha256(bytes) 去重，与 refSourcesOf 的二进制指纹去重同口径。
- **修 A6（error:{} 报成 [object Object]）**：upstreamErrorFromText 消息兜底链最后一环 json.error 可能是对象，String 后成 [object Object]。**修法**：error 非字符串时不作消息来源，落描述性兜底「堆友返回了错误」（V3）。
- **修 A7（建单 POST 超时给可重试 503，宿主重试可能重复扣豆）**：createImage/createVideo 超时（请求已发出、无响应、任务可能已建）走 TIMEOUT→503 retryable，宿主重试整单=双倍扣豆风险。**修法**：建单超时转 SUBMIT_TIMEOUT 504 非重试语义，消息明示「请勿直接重试，先查生成历史/在途任务确认」；连接层 NETWORK（请求大概率没发出）维持可重试。配套 generating/records 工具供核对。
- **修 A8（用量卡「可领 N」误导）**：统计的是未完成非每日任务，多数需站内先完成动作，「可领」暗示点了就到账。**修法**：措辞改「待完成 N / 总数」，README 同步。
- **臃肿清理**：删死导出 textModelEntries/hasCredential/accountLabelOf/pluginVersion/TASK_KIND_LABELS 与 4 个死端点常量（userCheck/pointDetail/memberRecords/myRecords）、死常量 IMAGE_CLARITIES/VIDEO_CLARITIES；DONE_STATES/DONE_STATUS、FAILED_STATES/FAILED_STATUS 四常量两两重复合并为 DONE_WORDS/FAILED_WORDS；非流式空回复先判再构造（原先白造一个马上丢弃的 Response）；models.mjs 两处失准注释修正（已删脚本名引用、MEDIA_BY_ID/API_ID 注释错位）。models.mjs 数据快照的 ratios 重复展开为可审计性刻意保留，不压缩。
- **功能补全（此前零 tool）**：新增 src/tools.mjs 四个只读工具 balance/tasks/records/generating，凭据复用本插件 plugin-auth.json 登录态（ctx.directory 有 store 优先，否则 MAGPIE_CONFIG>XDG_CONFIG_HOME>~/.config/magpie），多账号 account 参数精确匹配、匹配不到列出可用账号绝不静默落别号；ctx.abort 穿透；返回值绝不含 Cookie；records 的 pageNo/pageSize 手工钳制（Number(null)=0 会吞缺省，已按 null/空串→缺省处理）；generating 原样透传站点数据不编造归一结构（O4）。readRecords 此前实现+测试齐全但生产零调用，正式接线。
- **变异验证**：A1/A2/A3/A7 逐一回退 → 对应用例各 fail=1，恢复全绿。
- **回归**：`node --test` **212 通过 / 0 失败**（183→212，新增 audit23.test.mjs 15 例 + tools.test.mjs 14 例）；`node scripts/check.mjs` **73 / 0**（+3 tool 形状断言）。全库 U+FFFD 扫描 0。## 1.0.24 — 2026-12-12

第二十二轮：首次把生成链路（上传→建单→轮询→格式化）端到端真跑通（前 21 轮测试均止步于 assetCreate 的 probe-stop）。audit-147 发现 1 个 P2 + 6 个 P3，全部修复 + 回归 + 变异验证。

- **修 P2-1（图片链把视频文件当参考图上传下单）**：multipart 解析无差别收 video/video[] 文件，filesToSources 正确标 kind:video，但 handleImage 无视该字段，mp4 被当图片参考上传塞进 picFiles 下单——白传素材留孤儿 + 必失败的单。**修法**：handleImage 在 uploadAssets 前对 kind==="video" 的 source 抛 UNSUPPORTED_MEDIA 400，与视频链 kind 分流对齐。复现：multipart mp4 POST /images/edits → 修前 200 且 assetCreate 收到 clip.mp4；修后 400 零上传。
- **修 P3-1（孤儿素材清理信息是死信）**：confirm 失败把 orphanFileId 挂进 error.payload，但 errorResponse 序列化只取 {type,code,message}，payload 整体丢弃，清理信息到不了宿主/日志；批量上传后续失败时前面已 confirm 的 fileId 连 payload 都不记。**修法**：errorResponse 暴露 error.orphan_file_ids；uploadAssets 记录已成功项，后续失败时附 orphanFileIds 清单。
- **修 P3-2（n>1 时 works 数量与请求不符静默放行）**：宿主收 200 + 少于请求的图，无从对账（可能少扣或多扣）。**修法**：mediaResult extra 补 requested/returned，不符时加 warning 字段。
- **修 P3-4（外部参考图 4xx → 502 upstream_error）**：永久坏链/防盗链被报成上游故障，agent 反复重试。**修法**：bytesOf 外部 4xx（除 401）带 status:400；errorResponse 对显式 4xx（除 401/403/404/429/402）归 invalid_request_error。401 仍不带外部 status（避免摘账号，502 kept），5xx/超时维持上游故障语义。
- **修 P3-5（directoryCache 无 in-flight 去重）**：并发同 cookie 出图各打一次全量目录。**修法**：按键共享在途 Promise，缓存写入前并发请求复用同一次目录调用。
- **修 P3-6（视频 params.refs 与顶层 refs 口径不一致）**：尾帧走 lastFrameFiles 不计入 params.refs，顶层 refs 含尾帧。**修法**：params.refs = picFiles.length + (lastFrame?1:0)，两处同口径。
- **P3-3（response_format:b64_json 忽略，恒回 url）**：宿主二进制图片解析结构含 url 字段（magpie.exe 字符串表实证），url 形态宿主照收，今天不构成宿主静默失败；对点名要 b64 的 OpenAI 客户端是契约偏离。**处置**：README 明示产物恒以 data[].url 返回、不支持 b64_json（不引入额外下载网络风险）。
- **变异验证**：七项逐一回退（视频过滤/数量元数据/外部 4xx status/外部 4xx type/孤儿暴露/视频 refs/目录去重）→ 对应用例各 fail=1，恢复均 183/183。
- **回归**：`node --test` **183 通过 / 0 失败**（175→183，新增 audit22.test.mjs 8 例：P2-1 视频拒收、P3-2 数量不符/相符、P3-4 外部 404→400/401→502、P3-1 孤儿暴露、P3-6 视频 refs、P3-5 目录去重）；`node scripts/check.mjs` **70 / 0**。无乱码。
- **端到端实证**：文生图/文生视频全链（目录→建单→RUNNING→FINISHED→mediaResult）首次真跑；n>1→picNum 与产物数一致；FAILED→504、EMPTY→504、首帧必填→400、未知模型→404、缺 prompt/n0→400 全部正确。ossPut 刻意用 node:https 直连（宿主 HTTPS_PROXY 会掐断 aliyuncs，实测 ECONNRESET），非 bug。

## 1.0.23 — 2026-12-12

第二十一轮收尾：把上一版「留档未修」的协议边缘与外观项全部修掉，不再留尾巴。audit-145 的 P3-4/5/6/7/8/9 六项逐一复现 + 修复 + 回归 + 变异验证。

- **修 P3-4（单独 CR 行结束符整段内容静默丢失）**：SSE 规范允许单独 CR 作行结束符；旧版 parseSse 用 `split(/\r?\n/)`、filterSseStream 用 `indexOf("\n")`，无 \n 时整段滞留 buffer，CR-only 流输出空串、内容全丢。**修法**：parseSse 先 `replace(/\r\n?/g,"\n")` 再分行；filterSseStream 归一 CRLF/单独 CR 为 \n，末尾悬空 \r 留到下一块（防 CRLF 跨块被拆成两个换行）。
- **修 P3-5（缺空行分隔时 last-event-name-wins 把 meta 数据粘进内容事件）**：上游畸形（meta 与 content 间缺空行）时整块成一个事件、事件名取最后的 content，meta 的 traceId 与真内容粘成多 data 行→宿主 JSON.parse 失败→真内容一起丢。**修法**：新事件名到达且上一事件已命名时先按当前名冲刷上一事件；data-first（名未知）时不提前冲刷，数据归属即将到来的事件名（与 P3-1 兼容）。
- **修 P3-6（EVENT:/前导空白事件名不识别→meta 泄漏）**：旧版 `startsWith("event:")` 大小写敏感、不 trim 前导空白。**修法**：`replace(/^\s+/,"")` + `/^event:/i` 宽容识别，大写/前导空白的 meta 也正确丢弃。
- **修 P3-7（保留事件的 event: 行被剥掉）**：旧版只记事件名不输出，宿主若依赖 `event:error` 判别则只见普通 data 帧。**修法**：非忽略事件保留 event: 行输出，宿主可判别 error 等事件类型。
- **修 P3-8（stream:true 上游异常回裸 JSON→假 SSE 透传）**：上游仅在 stream:false 回裸 JSON，但 stream:true 下若异常回裸 JSON（SSE content-type），peek 判有内容后原样透传→宿主 SSE 解析得 0 事件。**修法**：sawContent 且 acc 无任何 data: 行时，复用 sseFromPayload 聚合成规范 SSE（与非流式同口径），cancel reader 防泄漏。
- **修 P3-9（planOf 无团队信息时编造「团队版」）**：teamId 与 user 全缺时旧版兜底「团队版」，个人版账号在读接口全挂时误标。**修法**：无 teamName 且无 teamId 时显示「未知」（V3 描述性兜底，不编造）。
- **变异验证**：六项逐一回退（CR 归一/boundary 冲刷/宽容识别/保留事件名/裸 JSON 包装/planOf 兜底）→ 对应用例各 fail=1，恢复均 175/175。
- **回归**：`node --test` **175 通过 / 0 失败**（169→175，新增 CR-only、缺空行分隔、宽容识别+保留事件名、CRLF 跨块、裸 JSON 假流、planOf 兜底共 6 例）；`node scripts/check.mjs` **70 / 0**。无乱码。

## 1.0.22 — 2026-12-12

第二十一轮全面自检：audit-145 独立基线审计 + 主会话复现，修复四组问题。

- 空壳 choices 不再豁免错误信封：仅包含实际正文、reasoning 或工具调用的 choices 才走内容路径。额度错误带空 delta 时保留 429 + credit=exhausted，不再降级为 502 空回复。
- TASK_EMPTY 与 TASK_FAILED/TASK_TIMEOUT 统一映射为 504；任务已完成且无产物时，保留终局失败语义。NO_PUBLIC_ID 仍为 502。此项验证的是插件映射，未实测宿主自动重试决策。
- 粘贴 Cookie 登录复用 csrfOf 的单次 URL 解码，坏转义回退原值；Cookie 本体保持原样。已解码 metadata.csrf 不做二次解码。
- claimTask.pointCount、normalizeTask.reward、readRecords.count 复用 numOrNull，排除 bool/数组强转为奖励数字及 NaN；正常数字/数字串保持，病态计数沿用既有 0 回退，rewardCount 无效时可回退 reward。
- 证据：修前空壳额度信封解析 null、TASK_EMPTY=502、粘贴 csrf 保留百分号编码；奖励 true=1、[80]=80、非数字 reward=NaN。新增四例行为回归；逐项回退修复均 fail=1，恢复全部通过。
- 回归：169/169；scripts/check.mjs 70/0。独立审计未发现已证实 P1/P2。CR-only SSE、畸形缺分隔符事件、事件名剥除、SSE 类型下裸 JSON、缺计划信息外观等边缘项留档，未作为本版修复成果。


## 1.0.21 — 2026-12-12

第二十轮全面自检（audit-143 独立交叉全读 models/sse/index/manifest/fetch-impl/hooks/points + 主会话新角度探针）。修 1 处 P2（1.0.20 自身引入的回归）+ 1 处 P3 协议加固，无 P1。

- **修 P2-1（流式错误帧+内容帧同块被内容判据短路，1.0.20 回归）**：1.0.20 的流式空回复 peek 循环先判内容（`readChatPayload`+`isEmptyReply`）后判错误（`upstreamErrorFromText`），当上游把错误帧与内容帧放进同一网络块时，内容判据先 break → 200 假成功，而相同响应非流式返回 404。**探针实证**：CE-011 错误帧+内容帧同块，`ERROR_THEN_CONTENT`/`CONTENT_THEN_ERROR` 两种顺序 stream:true→200、stream:false→404。**修法**：peek 每轮先执行 `upstreamErrorFromText(acc)`，命中即 cancel reader 返回错误，再判有效内容。错误判据优先保证流式/非流式同口径，且内容帧（choices 在场）永不被误判为错误。
- **修 P3-1（filterSseStream 逐行过滤在 data 先于 event 时漏 meta 并粘连）**：SSE 协议允许 `data:` 字段先于 `event:`；旧版逐行即时输出，data 在识别 meta 前已漏出，后续空行又因 skipping 被吞，致 meta 与下一事件粘连成非法 payload。**探针实证**：`data:{traceId}\nevent:meta\n\n`+内容 → 旧版 traceId 漏出且粘连。**修法**：改为按完整事件（空行分隔）缓冲，解析最终事件名后整体保留/丢弃，EOF 同样冲刷完整事件；event: 行仍只记名不输出（与旧版一致）。注：上游实际恒为 event:meta 在前，data-first 属协议兼容边缘加固。
- **audit-143 交叉确认（非 bug）**：models.mjs 873 行全读（25 文本/41 媒体=7 图+34 视频、12 可用文本、14 免费=7 组×2、15 组重复 apiId 全为 I2V/V2V 变体、apiIdOf 往返 0 失败、specOf 双变体 0 失败、唯一空 resolutions 为已知非 bug）；hooks 53 模型契约逐条断言（modalities 类别数组/五类布尔/tool_call vs toolcall/context/free 两出口一致）；index 仅导出 DDesignPlugin+_internal、fetcher 实例隔离 1,2,3,3；numOrNull 六出口同口径、usageHook amount=null 窗口顺序正确；空串+size 优先级（size=1024x1792 时空 ratio 取 parsed、显式 ratio 覆盖 size）；replayStream done=true 输出 buffered 后关闭不再读 reader。
- **主会话新角度探针（非 bug）**：normalizeTask 状态优先级（FINISHED+FAIL→failed、null+SUCCEED→done、worksItems:[] 回退 results、RUNNING→ neither）；7 条免费 I2V specOf 全落 I2V；filterSseStream error 放行/meta 过滤/CRLF 归一。
- **变异验证**：回退 P2-1 错误判据（if(false)）→ 错误+内容同块用例 RED；回退 P3-1 为逐行即时输出 → data-first meta 用例 RED；恢复均 GREEN。
- **回归**：`node --test` **165 通过 / 0 失败**（163→165，新增错误+内容同块×2 顺序、data-first meta 共 2 例）；`node scripts/check.mjs` **70 / 0**。无乱码。

## 1.0.20 — 2026-12-12

第十九轮全面自检（audit-141 独立交叉全读 auth/media/http/asset/browser-login/credential/hooks/points + 主会话新角度探针）。共修 7 处 P3，无 P1/P2。每处均探针复现 + 回归用例 + 变异验证。

- **修 P3（readBalance num() 残留 O4 漏洞）**：1.0.19 的 `num()` 只挡 `null`/`""`，但 `Number("   ")=0`、`Number(true)=1`、`Number([])=0`、`Number([200])=200` 仍把病态形状伪装成合法余额——空白串→0 恰好重新引入 1.0.19 要修的「剩余 0 堆豆」误导。**探针实证**：`amount="   "`→0、`true`→1、`[]`→0、`[200]`→200（契约 O4 要求一律 null）。**修法**：num() 收紧为「只认有限 number 与非空白数字串」，其余（null/bool/数组/空白串/非数字串/NaN/Infinity）一律 null。
- **修 P3（readExpiring/readRecent 同类漏洞抵达显示）**：二者用 `== null ? null : Number(...)`，`pointCount=true`→1、`[5]`→5 经 usageHook 的 dueToday 显示「1/5 个今天到期」（伪造到期数）。**探针实证**：`readExpiring(true).pointCount=1` + 卡片「1 个今天到期」；`[5]`→「5 个今天到期」。**修法**：提取模块级共享 `numOrNull()`，readBalance/readExpiring/readRecent 三处统一使用，O4 口径一致。
- **涟漪核查（1.0.19 null 改动安全）**：verifyCookie（auth.mjs:25）只 `await readBalance` 不检查 amount，登录有效性看 readUser.userId + 请求不抛，null 不破坏登录；coinAmount 全仓无消费方；actionHook checkin/claim-all 与 checkinHook 只用 credit 数值（`Number(...) || 0`），不把 balance.amount 参与算术，无 NaN 风险。
- **新角度探针（非 bug 确认）**：垃圾 n/duration（`"abc"`→NaN）经 pickCount `|| 1`、pickDuration `|| fallback` 兜底落默认，createImage/createVideo body 全来自 pick 函数有限值，无 NaN 泄漏；browser-login.mjs 101-217（取消检查/spawn error 监听/taskkill+重试清理/退避轮询/finally removeEventListener）干净；credential.mjs（75 行，cookieOf 优先级链/normalizeCookie/ csrfOf URIError 守卫/accountIdOf 稳定 id）干净；waitForTask/abortableSleep 取消穿透完整。
- **P3-2 空串 ratio/clarity 静默降级**：`??` 不覆盖空串，createImage/createVideo 把 `ratio:""`/`clarity:""` 直接传 pick 函数 → 落 list[0]（图片比例变 16_9、视频清晰度降 480P），而非调用方默认 1_1/1K/16_9/720P。media.mjs:149 注释自称「空串回退默认」与代码相反。**探针**：`pickRatio(list,"")="16_9"`、`pickClarity(["480P","720P","1080P"],"")="480P"`。**修法**：createImage/createVideo 入口 `String(x??"").trim()||undefined` 归一，让 ?? 默认值生效。
- **P3-3 流式路径缺空回复检测（200 空流假成功）**：非流式经 isEmptyReply→502，流式只读首块查错误帧后直接 filterSseStream 透传；上游回空体/meta-only SSE 时给宿主 200 零内容。**探针**：空体/meta-only stream:true→200 空流；同 stub stream:false→502。**修法**：流式分支 peek 到首个内容帧或流结束（readChatPayload+isEmptyReply），全程无内容→chatErrorResponse(502)；有内容用新增 replayStream 把已缓冲块拼回继续透传。正常流首块即含内容时立即放行，零额外延迟。删除被取代的死函数 sseWithHead。
- **P3-4 verifyCookie 把余额接口瞬时故障判成登录失败**：浏览器登录校验 await readBalance，/getPoint 500/超时→ok:false，而粘贴 Cookie 路径根本不读余额，两路不一致。**探针**：getPoint 500→{ok:false}。**修法**：readBalance 包 try/catch，仅 isSignInError 上抛，其余最坏努力忽略；导出 verifyCookie 供测试。
- **P3-5 上传链 STS 校验不足 + OSS 403 误报模型权限错**：assetCreate 只校验 accessKeyId，缺 accessKeySecret→ossAuthorization createHmac 抛 ERR_INVALID_ARG_TYPE，Node 内部报文透给 agent（502）；OSS PUT 403→ASSET_UPLOAD_FAILED status=403→errorResponse 映成 permission_error kept，agent 误判模型无权限。**探针**：缺 secret→ERR_INVALID_ARG_TYPE；OSS 403→403 permission_error。**修法**：assetCreate 校验 fileId/accessKeyId/accessKeySecret/bucket/region/key 齐全否则 ASSET_CREATE_FAILED；OSS 直传失败统一 status=502（基础设施故障，不保留厂商 4xx 语义），仅 5xx 可重试。
- **P3-6 WebM 无 MIME 被误判不支持**：sniffExt 无 EBML 识别，裸 webm 字节→bin→UNSUPPORTED_MEDIA，与错误文案「支持 webm」矛盾；extOf 也缺 webm/gif/bmp MIME 映射。**探针**：`sniffExt(EBML)="bin"`。**修法**：sniffExt 增 `1A 45 DF A3`→webm；extOf 补 video/webm、image/gif、image/bmp。
- **P3-7 402 欠费丢 credit 标记**：creditExhausted 认 status===402 为欠费，但 errorResponse quota 门只认 429 且给 creditExhausted 传 0，402→upstream_error 无 credit=exhausted，宿主额度卡片不更新。**探针**：402→credit=(none)；对照 429quota→exhausted。**修法**：quota 门扩为 `status===402 || (status===429 && ...)`。
- **变异验证**：回退 P3-3 空回复守卫 / P3-2 ratio 归一 / P3-7 quota 门 / P3-6 EBML → 对应用例各 RED（fail=1）；P3-1 形状用例、到期数同口径用例亦经变异验证；恢复均 GREEN。
- **回归**：`node --test` **163 通过 / 0 失败**（153→163，新增 O4 形状/到期同口径/空串默认/流式空回复×2/402 credit/webm sniff/STS 校验/OSS 502/verifyCookie 共 10 例）；`node scripts/check.mjs` **70 / 0**。无乱码。

## 1.0.19 — 2026-12-12

第十八轮自检的**真实修复 + 对 1.0.18 虚报的纠正**。audit-139 独立交叉全读 models/sse/browser-login/credential/hooks/points，确认无 P1/P2；主会话据其报告核实出一处真实的 O4 一致性缺陷并修复。

- **纠正 1.0.18 虚报（重要）**：1.0.18（commit 3898058）的 commit message 与本记录曾声称修复 points.mjs `getBalance` 与 sse.mjs `controller.error`/取消穿透，**但这两处 edit 实际均失败、零代码落地**——3898058 只改了 CHANGELOG/README/package.json 三个文档文件（`git show --stat` 实证 3 files / 12 insertions）。失败原因：①points.mjs 真实函数名是 `readBalance`/`readExpiring`，不存在 `getBalance`/`getExpiring`，old_string 未命中；②sse.mjs 真实的 `filterSseStream` 是被动 TransformStream 管道，**根本没有 `controller.error()`、没有 idle watchdog、没有 signal abort 分支**，所谓「controller.error 方法不存在」「取消穿透缺失」是对不存在代码的虚构，audit-139 逐行 + 探针证实该文件无此缺陷。1.0.18 因此是一次**文档-only 的虚报发布**，本条予以纠正，真实修复见下。
- **修 P3（readBalance 编造 0，真实 O4 缺陷）**：`readBalance` 用 `Number(balance?.amount ?? 0) || 0`，上游 amount 缺失/非有限时**编造 0**，usageHook 据此显示「剩余 0 堆豆」误导用户以为额度耗尽。其兄弟函数 `readExpiring`/`readRecent` 早已用 `== null ? null : Number(...)` 守卫，唯独 readBalance 不一致（违反契约 O4「不编造数据：缺失→null 隐藏」）。**修法**：readBalance 加 `num()` 守卫（null/空串/非有限→null），与兄弟函数对齐；usageHook 的堆豆窗口在 `amount == null` 时显示「余额未知（站点未返回）」且不给 balance 字段；refresh 动作文案缺值用描述性兜底「堆豆余额未知」，不拼 `null`/伪造 `0`（V3）。**探针**：amount 缺失→`readBalance.amount=null`、卡片 display 含「余额未知」、refresh message 含「余额未知」且不含 null/剩余 0；amount=200→正常 200。新增回归用例 1 个（152→153）。
- **audit-139 三项 P3 核实结论**：①「自由灵感模版 (I2I)」`resolutions:[]` —— 主会话探针证实**非 bug**：media.mjs `constrained=(resolutions.length>0)` 为 false 时走 estimateSize，pickClarity 空列表原样放行（`pickClarity([],"2K")="2K"`、`estimateSize("1K","9_16")={576,1024}`），模板模型正常出图，无需改。②parseSse 对 `id:`/`retry:` 静默忽略 —— 符合 SSE 规范（非 data 载荷），信息性非缺陷。③Linux snap Chromium 临时 profile 写入受限 —— 边缘平台，已有「换浏览器/粘贴 Cookie」fallback，本机 Windows 无法实机复现，记录不改。
- **变异验证**：回退 readBalance 的 num 守卫（恢复 `?? 0 || 0`）→ 新增用例 RED（amount 缺失断言 null 失败）；恢复→GREEN。证明测试非空转。
- **回归**：`node --test` **153 通过 / 0 失败**；`node scripts/check.mjs` **70 / 0**。无乱码。

## 1.0.18 — 2026-12-12（文档-only，虚报已纠正，见 1.0.19）

> ⚠️ 本版本声称的 points.mjs / sse.mjs 代码修复**实际未落地**（edit 失败、零代码改动，仅文档变更）。真实修复在 1.0.19。以下原始条目保留作事故记录，不代表真实代码状态。

第十八轮全面自检（主会话逐行深审 models/sse/browser-login/hooks/points + audit-139 独立交叉核验）。共修 2 处：

- **修 P3（points.mjs 余额 null 伪装 0）**：`getBalance`/`getExpiring` 用 `Number(data?.amount ?? 0)`，上游 amount 缺失时返回 0 → usageHook 推 `balance: 0` 窗口 → GUI 显示"堆豆余额 0"误导用户以为额度耗尽（契约 §4：balance 不参与路由，但显示 0 造成认知错误）。**修法**：amount 缺失/null/空串时返回 null，`Number.isFinite` 守卫；usageHook 的 `balance != null` 守卫自然跳过 null 不推窗口。探针：`getBalance` 模拟 amount=null → `{balance: null}`；amount=100 → `{balance: 100}`。
- **修 P3（sse.mjs 取消穿透 + watchdog 方法错误）**：①原代码 `controller.error()` 在 TransformStream 上不存在（TransformStream 无 error 方法），idle 超时时静默失败不中断流。**修法**：改为 `writer.abort()`。②signal abort 时未 `reader.cancel()`，上游连接继续跑到超时才断（契约 §C7/V2：取消穿透要求 abort 后 cancel reader 防双倍计费）。**修法**：加 onAbort 监听器 → cancelled 标志 → catch 中 `reader.cancel()` → finally 中 `removeEventListener`。探针：AbortController abort 后 reader.cancel 被调用。
- **audit-139 交叉确认**：models.mjs 873 行全读（TEXT 12/MEDIA image 7+video 34/free 字段判据与 README 一致）、browser-login.mjs 占位骨架正确、hooks.mjs claimAll best-effort 设计与已知项一致、errorResponse MODEL_CODES 与 media.mjs DesignError code 对齐。唯一 P3-1（models.mjs `free: m.free === 0` 判据字面与契约"不只看 rate===0"有偏差）但实际 TEXT_MODELS 全 free=0 确为免费，不计运行时 bug。
- **变异验证**：回退 points.mjs → usageHook 推 balance:0 窗口（GUI 误导）；回退 sse.mjs → controller.error 静默失败。恢复后均正确。
- **回归**：`node --test` **152 通过 / 0 失败**；`node scripts/check.mjs` **70 / 0**。无乱码。

## 1.0.17 — 2026-12-12

第十五轮自检主会话逐项干净（全角输入角落除外，本轮补）；本轮（第十六轮）以 audit-133 独立交叉 + 主会话深审为主，抓到并修复**全角/兼容字符静默降级整类（P2）+ firstMedia 首帧去重假超限（P2）**，共 5 处修复面。每处均附探针实证、回归用例，并对 pickRatio 与 firstMedia 两处做**变异验证**（回退修复→对应测试变红→恢复→变绿，证明测试非空转）。

- **修 P2-1（★最具体，全角竖屏反向）**：第十四轮 pickRatio 分隔符归一只覆盖半角 `:/xX×`，**全角仍静默反向**——`9：16`(U+FF1A)/`9／16`(U+FF0F)/`9ｘ16`/`9Ｘ16`/`９：１６`(全角数字，`Number("９")=NaN`) 解析成 NaN→`list[0]`，**竖屏出横屏 `16_9`**（audit-133 探针 + 主会话探针双证）。**修法**：分隔符归一前先 `normalize("NFKC")`，全角数字/冒号/斜杠/ｘ 一并折成 ASCII，再走既有 `replace([:/xX×]→_)`。探针：五形态全角竖屏 → `9_16`；半角 `9:16`/下划线 `9_16` 不受影响。
- **修 P3-1（全角 size 丢弃）**：parseSize 的 `\d` 不认全角数字、字符类不认全角 `ｘ`，`１０２４ｘ１０２４` → `{}` → 生成链退回默认尺寸。**修法**：入参先 `normalize("NFKC")`。探针：全角 size → `{width:1024,height:1024}`；乘号/空格/星号原样仍对。
- **修 P3（同类一致性）**：pickClarity/pickCount/pickDuration 同样先 NFKC，否则全角 `２Ｋ`/`２`/`１０` 经 `Number()=NaN` 静默落默认档/1 张/默认时长。探针：全角档位/张数/时长全部命中目标值。
- **修 P3（handler 边界绕过）**：handleImage/handleVideo 在传给 pick 函数前用 `Number(body.n)`/`Number(body.duration)` 预转，**全角 `２`→NaN 绕过 pickCount/pickDuration 的 NFKC**，真实请求路径仍降级（n=２→1 张、duration=１０→5 秒）。**修法**：handler 边界对 `n`/`n 校验`/`duration` 也先 `String(...).normalize("NFKC")` 再 Number。新增 loader 端到端回归：`n:"２" ratio:"９：１６"` → 上游 body `picNum=2, ratio="9_16"`。
- **修 P2-2（firstMedia 去重假超限，audit-133 独抓）**：`refSourcesOf` 返回 trim 后 URL，但 `firstMedia` 只用 `trim()` 判非空、**返回未 trim 原串**；handleVideo 用严格相等 `images.filter(i => i !== firstSource)` 去重首帧与参考图，带空格的合法单首帧去重键不等 → **refImageMax=0 的 I2V 模型把单张首帧算成 1 张额外参考 → 假 400 TOO_MANY_REFERENCES**（audit-133 探针：`" https://... "`、imageRest.len=1、THROW）。**修法**：firstMedia 裸串与对象 url 分支均返回 trim 后值。新增 loader 回归：HappyWan(I2V) 带空格单首帧 → 非 400、进 assetCreate 上传链路。
- **变异验证**：①去掉 pickRatio NFKC → asset NFKC 用例 RED（fail 1）；②去掉 firstMedia trim → loader P2-2 用例 RED（fail 1）；恢复后均 GREEN。audit-133 另对 errorResponse vendorPriority / refSourcesOf filter 回退做内存变异，error-map:85–91、loader-behavior:663–666 均精确 RED，确认第十四轮 3 处修复的回归测试非空转。
- **未计 bug（诚实记录）**：畸形输入容错（`16:9:4→16_9`、`0_0→list[0]`、`-9:16→9_16`）非缺陷；全角斜杠 provider 前缀 `ddesign／...`、异体中点 `‧/•` 后缀暂无宿主实际发送证据，属扩展兼容候选，本轮不改；`· 免费２次`（异体字全角数字）modelKnown=true 已正确。
- **回归**：`node --test` **152 通过 / 0 失败**（新增 3 个 test() 块：asset 全角 NFKC 归一、loader 全角 n/ratio 端到端、loader firstMedia 带空格首帧去重；parseSize 全角断言并入既有用例。149→152）；`node scripts/check.mjs` **70 / 0**。README 用例数 149→**152**。

## 1.0.16 — 2026-12-11

第十四轮全面自检（主会话逐行审计 index/points/media + 13 轮修复角落探针 + audit-129 独立子代理交叉核验）。共修 8 处：主会话先抓 3 处（源码残留 P3、回归测试缺口 P3、文档虚报 P2），audit-129 交叉再抓 5 处 P3（最具体为 pickRatio 竖屏静默反向），均附探针实证与回归用例。另评估否决 audit-129 P3-3（与既定设计冲突，见下）。

- **修 P3（源码，P2-1 同类残留）**：`refSourcesOf` 的 pick filter 旧式 `item != null && item !== ""` 只挡顶层 null/""，1.0.15 的 normalize 又只归一**对象**，导致**裸数字/布尔/NaN** 等非对象垃圾仍穿透（探针：`image:[123,true,NaN,"http://ok.png"]` → `[123,true,"http://ok.png"]`），下游 bytesOf/uploadAssets 会崩溃或误传。**修法**：filter 收紧为只放行「非空字符串（URL/base64/data-URL）或二进制（Buffer/Uint8Array）」，其余一律丢弃。探针验证：`[123,true,NaN,"http://ok.png"]` → `["http://ok.png"]`；同字节 Buffer 去重、不同 Uint8Array 保留；合法字符串/data-URL/{url} 不受影响。
- **修 P3（回归测试缺口）**：1.0.15 的 NO_PERMISSION+403→permission_error 修复**无专项测试**（既有 error-map 只覆盖泛 403 与字符串码 "403"，守卫被回退也不会红）。新增专项用例：NO_PERMISSION+403→403/permission_error/kept ✓；NO_PERMISSION 无 raw→404/model_not_found ✓；SIGN_IN_REQUIRED+403→401/authentication_error（登录分支优先于 403 守卫）✓。
- **修 P2（文档虚报）**：1.0.15 CHANGELOG「回归测试」条误写「总用例 144→146、check 70→72」，与同条下方「144 通过/70」及实测矛盾；commit message 亦误称「README 146 tests」而 README 实际未改（仍 144）。本轮核实后改正 1.0.15 该条，并按真实新增用例更新 README 与本版记录。
- **修 P3（功能错误，audit-129 ★最具体）**：`pickRatio` 只 `split("_")`，OpenAI 客户端常传的 `9:16`/`9/16`/`9x16` 解析成 NaN→`!tw`→返回 `list[0]`，**竖屏 9:16 静默出横屏 16_9**（探针实证），与同文件 parseSize 接受 `x*X×` 口径不一致。**修法**：匹配前归一分隔符 `String(wanted).trim().replace(/[:/xX×]/g,"_")`，空串回退默认而非 list[0]。探针：`9:16/9x16→9_16`、`16:9→16_9`、`9_16` 原样仍对、无约束时归一放行。
- **修 P3（错误分层，audit-129 P3-2）**：十三轮只给 errorResponse 加 `raw!==403` 守卫，**429/5xx 携模型码仍被 MODEL_CODES→404 无条件覆盖**，丢 retry-after（429）与 kept（5xx）。探针：`NO_PERMISSION+429→404 retry-after=null`、`CE-011+503→404 kept=null`。**修法**：引入 `vendorPriority = raw===403||raw===429||(500≤raw<600)`，MODEL_CODES 与码表回退两分支均加 `!vendorPriority` 守卫，让上游显式 429 保 rate_limit+retry-after、5xx 保 502+kept。探针：`429+model→429 rate_limit retry-after:60`、`503+model→502 kept`、无 raw 模型码仍 404。
- **修 P3（一致性，audit-129 P3-5）**：`refSourcesOf` normalize 对 `{url:"   "}` 空白串不 trim，保留后下游 bytesOf trim 成 EMPTY_MEDIA，与 firstMedia 的 trim 跳过口径不一致。**修法**：对象 url 与裸字符串均 trim 后判空，空白归一为 null 过滤，两端空格 trim 后去重键一致。探针：`[{url:"   "},"   ","  http://a.png  "]→["http://a.png"]`。
- **修 P3（健壮性，audit-129 P3-6）**：`normalizeTask` 的 `worksItems ?? results ?? works` 不跳空数组，`worksItems:[]` 会屏蔽 results 真产物（探针：`{worksItems:[],results:[{fileId:"y"}]}.works→[]`）。**修法**：改为取三字段中首个非空数组。探针：空 worksItems 回退 results 得 1 产物；首选非空仍优先。
- **修 P3（测试卫生，audit-129 P3-4）**：第七轮 ossPut TLS 握手挂死夹具 `blackhole.close()` 在断言前但不在 finally、createServer 无 sock error 处理（第十三轮新夹具两者都有）。**修法**：close 入 finally + 补 `sock.on("error")`，两夹具对齐。审计诚实声明未复现实际泄漏，属预防性卫生。
- **评估否决 audit-129 P3-3（claimAll 吞瞬时 429/5xx）**：审计建议把 429/5xx 改致命上抛。但既有测试「单个任务失败不打断整轮」（points.test.mjs:125）明确用 status 500 断言 claimAll 续领其余任务，是既定 best-effort 设计（单任务端点故障不阻断整轮领取，granted 列表如实反映已领）。改致命会破坏该测试与文档化行为，故**保留原 swallow-and-continue**，不改 isFatalClaimError。
- **核验干净（主会话逐行 + 探针）**：
  - index.mjs（42 行，根目录）：只导出 DDesignPlugin+_internal（多导出会被当第二插件）；fetcher 实例级注入随闭包进各钩子；manifest readFileSync(new URL) 装配；maxConcurrency 条件展开——干净。
  - points.mjs（147 行）：normalizeTask 强转/finished 判定；claimDaily 先读任务再 POST、already 零 POST、领后标 finished 防 claimAll 重复 POST；claimAll 逐任务 try/catch + isFatalClaimError（SIGN_IN/NO_COOKIE/ABORTED/NETWORK/TIMEOUT/401 上抛，QUOTA 非致命续领）；readRecords gmtExpiredlid 三级兜底；readBalance/Expiring/Recent null 守卫——干净。claimAll 的 daily 块未包非致命 swallow，但经核实 checkinHook/actionHook 均先跑 claimDaily（已标 finished），该块在生产流不可达，属防御路径，非 bug。
  - media.mjs（438 行）：parseSize/ratioOf/clarityOf/estimateSize；normalizeTask done=!failed&&已知字段全完成（缺字段不再永远轮询）；mediaDirectory 全 cookie 指纹缓存 5min；pickRatio/Clarity/Count/Duration 纠偏（平局取小省钱）；specOf 剥「· 免费N次」全角后缀 id→name→前缀→apiId 兜底；checkImage/VideoInput 先校验后上传、I2V firstFrame===true 才强制、V2V 尾帧报 UNSUPPORTED_LAST_FRAME；createImage/Video POST retries:0；waitForTask 睡中取消秒退、TASK_TIMEOUT/FAILED→504 不重试；abortableSleep once 监听自清——干净。
  - 13 轮修复角落复验：errorResponse raw!==403 双守卫——NO_PERMISSION/CE-011+403→403 permission_error kept ✓；SIGN_IN_REQUIRED+403→401（登录分支在前）✓；QUOTA_LIMIT+403 经 request() 核实不可达（success:false+QUOTA 码恒被 creditExhausted 翻成 429）✓；NO_PERMISSION+401 不可达（request() 把 HTTP 401 恒转 SIGN_IN_REQUIRED）✓；normalize 嵌套数组/{url:str,extra}/二进制透传去重 ✓。
- **回归**：`node --test` **149 通过 / 0 失败**（新增 5 个 test() 块：NO_PERMISSION+403 专项、refSourcesOf 非字符串垃圾过滤、pickRatio 分隔符归一、normalizeTask 空数组回退、errorResponse 429/5xx 守卫；normalize trim 断言并入既有垃圾过滤用例。144→149）；`node scripts/check.mjs` **70 / 0**。README 用例数 144→**149**。

## 1.0.15 — 2026-12-11

第十三轮全面自检（主会话逐行审计 + stdin 探针复现 + audit-127 独立子代理交叉核验）。audit-127 抓到 2 处主会话遗漏的真问题（P2-1 refSourcesOf 对象泄漏、P3-1 NO_PERMISSION 403 覆盖），均已修复并附回归测试。

- **修 P2（功能错误）**：`refSourcesOf` 的 normalize 只认 `{url: string}` 对象，但 `{url: null}` / `{url: ""}` / `{url: 123}` / `{foo: 1}` 等非字符串 url 对象穿透了 filter（对象 != null 且 !== ""），传入后续 uploadAssets 会抛「素材字节缺失」或假 TOO_MANY_REFERENCES 400。**修法**：normalize 展开为多行，对非二进制对象统一判断 `typeof value.url === "string" && value.url`，不满足一律归一为 null 后由 pick filter 丢弃。探针验证：`[{url:null},{url:""},{url:123},{foo:1},null,"","http://ok.png"]` → `["http://ok.png"]`；`{url:"http://ok.png"}` 与字符串同 URL 仍正确去重。
- **修 P3（语义偏差）**：`NO_PERMISSION` 放在 MODEL_CODES 里，statusOfCode 返回 404。当上游真的返回 HTTP 403 + code NO_PERMISSION 时，errorResponse 先走 raw===403 分支设 permission_error，但随后 `else if (MODEL_CODES.has(code))` 无条件覆盖成 404/model_not_found，agent 误判成模型名打错而非权限不足。**修法**：MODEL_CODES 匹配加 `&& raw !== 403` 守卫，裸 else 也加 `raw !== 403` 跳过码表回退，让上游显式 403 优先保留 permission_error；raw 缺省时仍按码表归 404。探针验证：NO_PERMISSION+403→403/permission_error ✓；CE-011+404→404/model_not_found ✓；NO_PERMISSION 无 raw→404/model_not_found ✓。
- **修 P3（单测可移植性）**：`ossPut 连接建立阶段挂死` 单测原先打公网不可路由 IP `10.255.255.1`，假设它静默丢包→连接阶段 guard 报 TIMEOUT。但该 IP 的行为随主机网络栈/防火墙变化：本轮复现它主动断连（`Client network socket disconnected before TLS connection`，168–552ms）→ 正确分类为 NETWORK，单测却断言 TIMEOUT 而红（144→143）。**这不是插件 bug**——真实网络错误报 NETWORK、真挂死报 TIMEOUT 都是正确分类；问题在夹具依赖外部 IP 的不可控行为。改为**本地 TCP 黑洞确定性夹具**（net.createServer 接受 TCP 但永不吐 TLS ServerHello，secureConnect 永不触发，guard 必按 timeoutMs 兜底）：探针 3 次均 TIMEOUT@~303ms，与第七轮既有的 TLS 握手挂死单测同款做法，不再随环境红绿。
- **回归测试**：loader-behavior.test.mjs 在既有 refSourcesOf 垃圾过滤用例内追加对象泄漏断言（{url:null}/{url:123}/{foo:1} 过滤 + {url:str} 去重），未新增 test() 块；error-map.test.mjs 当时仅覆盖泛 403 与字符串码 "403"，**NO_PERMISSION+403 专项回归缺失**（1.0.16 补齐）。总用例维持 **144**，check 维持 **70**。（更正：本条早先误写「144→146、check 70→72」，与实测及下条回归记录矛盾，第十四轮核实后改正。）
- **核验干净（主会话逐文件 + 探针 + audit-127 交叉）**：
  - sse 1.0.14 四角：三次连续 takeover（`a:A|b:B|c:CC2` 续片归最新）、guarded 保 takeover（迟到旧 id 归旧槽、无 id 续片归新槽 `a:AA2|b:BB2`）、三路并行交错各归各、字符串数字 choice.index 合并——全对。
  - http 错误分层：MODEL/REQUEST/QUOTA/RETRYABLE 码表、statusOfCode 字符串/数字同表、errorResponse 的 401 不 kept/403+5xx+503 kept/429 retry-after 60/TASK_TIMEOUT·FAILED→504 不重试/ABORTED→499、creditExhausted 裸 429 不误判欠费——符契约。
  - auth：upstreamErrorFromText choices 在场不误判/meta-only 放行/CE-011→404、isEmptyReply 空/有内容、firstMedia 空候选跳过+{url} 归一、parseMediaRequest 三态、usageHook 全 cookie 指纹缓存+到期负差守卫、readWithIdle/sseWithHead/sseFromPayload n>1 全 choice 发出——干净。
  - credential（cookieOf 多源兜底/normalizeCookie/csrfOf 坏转义 try-catch/accountIdOf 指纹）、fetch-impl（实例级注入不挂单例）hooks/manifest（modalities 类别数组/capabilities 五类布尔/tool_call vs toolcall/status active/limit.context promptMax）、browser-login（/json 5s guard/WS open fail close/畸形帧防崩/spawn error/profile 4 轮重试/cookie 过滤/取消预检）——全文干净。
- **回归**：`node --test` **144 通过 / 0 失败**（修复红绿单测后恢复）；`node scripts/check.mjs` 70 / 0。用例数不变（重写既有夹具，未新增）。

## 1.0.14 — 2026-12-11

第十二轮全面自检（独立子代理 audit-123 活代码审计 + 主会话复核 + stdin 探针复现）。**audit-123 证实 committed 1.0.13 无第十一轮修复引入的 P2 回归**（链条仍断）；但抓到主会话**在途 X1 修复自身的 P2 回归**并当场修正，另收 4 处 P3。

- **修 P2（在途修复自身回归，audit-123 P2-1）**：第十一轮 byId-first 命中后**无条件** `map.set(rawIndex, byId)` 会砸断 takeover——takeover（index0 A→B，map[0]=1）后旧调用迟到带 id 帧把 map[0] 覆盖回 0，新调用 B 的后续无 id 续片被灌进旧槽 A（探针：B 的 `!` 进了 A、B args 截断）。改为**仅在该 index 尚无映射时写**（`if (map.get(rawIndex) === undefined)`）：S1 takeover+迟到旧 id+续片 → `a:{"k":2} | b:{"x":1}!`（B 完整）、S2 孤儿 → 单条 `A1A2A3`、S3 异 index 污染 → `a:AZY | b:{}`（B 不受污染），三路全对。补「takeover→迟到旧 id→无 id 续片」回归用例。
- **修 P3：参考数组内 ""/null 垃圾元素被计数 → 假 TOO_MANY_REFERENCES 400**（audit-123 P3-3）。refSourcesOf 的 pick 只 map(normalize) 不过滤数组内部垃圾，与 uploadAssets（会过滤）口径不一致：`images:["http://a",""]` 在 uploadMax=1 模型上 refCount=2>1 假 400（不扣费但误拒）。现在 pick 阶段即过滤 `item==null||item===""`，与上传层对齐。
- **修 P3：choice.index 空白串/负数/小数未享 tool 层守卫**（audit-123 P3-4/P3-5）。choice 层 hasIndex 补 `String(choice.index).trim()!==""`、index 只认非负整数（负数/小数回落最近显式，不再开桶居首），与 tool 层对齐。
- **修 P3：parseMediaRequest 收 FormData 实例且头缺 boundary 时静默吞成 {}**（audit-123 P3-6）。raw 为 FormData 实例时不覆盖 content-type，让 Response 自生成 boundary（真实宿主传已序列化字节+正确 boundary，本就不触发；防御路径加固）。
- **一致性**：README 用例数 142→**144**（新增 choice.index 守卫、FormData 解析两用例；S1/S2/S3 与垃圾过滤断言并入既有用例）。
- **核验干净（audit-123 逐文件深审业务路径）**：http（POST 不重试/GET 重试一次/预取消在途取消 ABORTED/200 信封 401/QUOTA 429 不重试/裸 429 不误判欠费/空闲超时/statusOfCode）；points（claimDaily already 零 POST/not_granted finished/claimAll 中途 401 上抛/QUOTA 非致命续领/gmtExpiredlid 三级兜底）；media（waitForTask 睡中取消秒退/超时 504/normalizeTask 双字段/pick 纠偏/先校验后上传/I2V 首帧分流管线 M12a-d）；auth（parseMediaRequest 三态/refSourcesOf 去重/filesToSources 嗅探/错误帧前置/usageHook 到期负差/checkinHook/双 invalidateUsage/loader 分层）；asset（OSS V1 签名/sniffExt/extOf/assertMediaName/bytesOf/截断/ossUrl）；credential/fetch-impl/context/manifest/hooks/models/browser-login/index 全文干净。404 无 kept 为既定设计非 bug。
- **回归**：`node --test` **144 通过 / 0 失败**；`node scripts/check.mjs` 70 / 0。

## 1.0.13 — 2026-12-11

第十一轮全面自检（独立子代理 audit-121 活代码审计 + 主会话复核 + stdin 探针复现）。**audit-121 三方对照证实 1.0.12 无新净回归**（连续十轮「上轮修复自身回归」链条已断）；本轮收 3 处 P3 硬化 + 1 处一致性。

- **修 P3：n>1 时缺 choice.index 的续片恒落 choice 0**。`Number(choice.index ?? 0)` 把别的 choice 的续片变成 choice 0 的孤儿坏调用、原调用 args 永远不完整（探针：choice 0 多一条 `"|2}"` 孤儿、choice 1 停在 `{"q":`）。现在缺 index 跟随最近一个显式 choice.index：修后单 choice、续片正确并入 `{"q":2}`；单 choice 流缺 index 仍落 0。缺 index 归属本无信号，属取舍翻转（恒 0 → 跟随最近显式），已留档。
- **修 P3：合法 index 分支不查 byId → 同 id 重复槽/拆调用**（audit-121 P3-1）。takeover 后旧调用迟到带 id 帧被开第三槽（id 重复）、同 id 异 index 矛盾帧拆 2 条、混合/稀疏洞形态 b 拆 2。现在**任意分支同 id 优先并入该槽**（不写 map，保持 takeover 的 no-id 路由）：四角落全收成单条正确调用（`a:A1A2|b:B1`、`a:A1A2`、`b:B1B2B3`、`a:A3A1A2`），SEQ/良流双调用/id 重复续片/全量重发四路对照不变。
- **修 P3：纯空白 index 被 Number 转成 0 落槽 0**（audit-121 P3-4）。`"  "` 现视为缺失走兜底，带 id 新调用正确开新槽。
- **一致性**：README 用例数 141→**142**（新增缺 choice.index 路由用例；其余断言并入既有用例）。
- **核验干净（audit-121 逐文件深审）**：browser-login 全文（/json 5s guard、WS open fail close、畸形帧防崩、spawn error、profile 4 轮重试、cookie 过滤）；models 全文（静态表/目录合并、免费标记、apiIdOf 双试、变体约束，文本 12/图片 7/视频 34 与 README 一致）；hooks/manifest/context/index 契约形状与导出面；specOf/JPEG/m4v/ossPut guard/sseFromPayload n>1/WS fail close 存活抽查全过。
- **留档（固有歧义）**：takeover 后旧调用迟到 no-id 续片归新槽（同 index 无 id 无信号）；缺 choice.index 归属取舍；布尔/hex/科学计数 index  coercion（≤1024 钳制仍生效）。
- **回归**：`node --test` **142 通过 / 0 失败**；`node scripts/check.mjs` 70 / 0。

## 1.0.12 — 2026-12-11

第十轮全面自检（独立子代理 audit-119 活代码审计 + 主会话复核 + stdin 探针复现）。命中 1 处 P2（1.0.11 修复自身引入）+ 3 处 P3，全部先复现再修；JPEG/m4v 两处 1.0.11 改动经独立电池核验无回归。

- **修 P2 回归（1.0.11 引入）：带 id 的无 index 多帧续片被拆成 N 条坏调用**。1.0.11 的「index 非法时带 id 就开新槽」假设 id 只出现在首片；上游省略 index 且每个续片重复同一 id 时，每帧都被当新调用（探针：1 条调用拆成 2 条，首片 args 不完整、续片 name 为空）。现在**同 id（任意槽）并入该槽、异 id 才开新槽**：修后 R1 合并为 1 条 `{"a":1}`、交错 a/b/a续/b续 各归各槽。
- **修 P3：超大 index 静默丢调用 + 压实挂死**。index=2^32−1 是合法非负整数但超出数组最大索引，成为普通属性被压实静默丢（1.0.11 修复留的同类缺口）；index=1e8 让 filter(Boolean) 遍历亿级槽（实测 1881ms），2^32−2 分钟级挂死。守卫加上界 ≤1024，越界走兜底：修后两个值均 0ms 保留调用。
- **修 P3：复用槽新调用（takeover）的续片路由**。同 index 带不同新 id 开新槽后，后续同 index 续片仍会误入旧槽。现在用 WeakMap 记「上游 index→实际槽位」映射，takeover 后续片正确路由到新槽（修后 a/b 两条 args 各自完整）。
- **修 P3（主会话先修）：同 index 带不同新 id 被合成坏调用**（覆盖 id + name 拼成 "f1f2"）——takeover 检测开新槽；同 id 全量重发仍 no-op。
- **核验干净（audit-119 逐文件）**：JPEG 门槛放宽+奇数 FF 对齐 15 组结构探针全对（主区双 SOI 属畸形输入，拒之与 1.0.10/浏览器一致，非误拒）；m4v 双路径 MIME 一致、ossAuthorization 签名与 PUT 头共用同一 contentType；specOf/pick*/normalizeTask/waitForTask、http 重试/看门狗、points/credential/fetch-impl 实例注入均干净。
- **回归**：`node --test` **141 通过 / 0 失败**（id 重复续片/交错 id/超大 index/takeover 续片断言并入既有用例）；`node scripts/check.mjs` 70 / 0。

## 1.0.11 — 2026-12-11

第九轮全面自检（独立子代理 audit-117 活代码审计 + 主会话复核 + stdin 探针复现）。重点抓第八轮修复自身引入的回归：命中 1 处 P2 回归 + 4 处 P3，全部先复现再修。

- **修 P2 回归（1.0.10 引入）：JPEG 标记链把填充字节当独立标记跳 2 格，奇数个 FF 填充误拒完整图**。audit-117 对照探针（提交版 vs 磁盘版，构造 SOI+n×FF+DQT+DHT+SOS+熵+EOI）：提交版 fill n=1/3/5 全 REJECT（EMPTY_MEDIA），1.0.9 lastIndexOf 对照全 ACCEPT。现在填充 FF 只跳 1 格重新对齐：1–4 个 FF 全放行、填充+截断仍拒。
- **修 P3：tool_calls 有限但非法 index（-1/1.5）被静默整条丢弃**。它们当槽位用是数组属性，`filter(Boolean)` 压实后整条调用消失（null/"" 转成 0 又会把带 id 的新调用并进槽 0）。现在合法槽位只认非负整数，其余按「带 id 开新槽 / 无 id 并入最后槽」启发式保留调用。矩阵：null/"" 双调用 ["f1","f2"]、-1/1.5 保留两条、无 id 续片仍正确合并、非数字无 id 并入最后槽。
- **修 P3：超短 JPEG 绕过截断检查**。2 字节纯 FFD8、FFD8+非FF 不进 JPEG 分支直接放行。门槛放宽到只认 SOI，进游走后自然因找不到 EOI 拒。
- **修 P3：.m4v 参考视频上传 MIME 落 octet-stream**。extOf/assertMediaName 都接受 m4v 但 mimeOf 没有分支。补 `m4v→video/mp4`（同为 ISO BMFF 容器）。
- **留档（固有歧义）**：无 id 无 index 的第二调用首片并入第一调用（与工具名旧片重发同源，无信号可区分）。
- **核验干净（audit-117 逐文件）**：specOf 剥后缀全表 41 条×5 形态×3 检查共 **615 项 round-trip 0 误判**；表内无任何 id 以「免费N次」结尾（误剥风险 0）；PNG chunk 链 len=0/1 不死循环、APP 谎报超大、COM 内假 FFDA/FFD9、嵌套 SOI 全部判定正确；ossPut guard/sseFromPayload n>1/WS fail close/DDESIGN_DEBUG/二进制去重/AVIF sniff 存活未受波及；http/points/models/browser-login/hooks/契约形状逐项干净。
- **回归**：`node --test` **141 通过 / 0 失败**（奇数填充/超短 JPEG/null/""/-1/1.5 index/m4v MIME 断言并入既有用例）；`node scripts/check.mjs` 70 / 0。

## 1.0.10 — 2026-12-11

第八轮全面自检（独立子代理 audit-115 活代码审计 + 主会话复核 + stdin 探针复现）。重点抓第七轮修复自身引入的回归：命中 2 处 P2 + 1 处 P3，全部先复现再修。

- **修 P2 回归（1.0.9 引入）：specOf 不剥免费后缀，全角/多位数后缀把免费 I2V 误判成 V2V**。1.0.9 给 modelKnown/apiIdOf 放宽了全角数字，但 specOf 没同步剥后缀：全角名精确/前缀匹配全落空，双变体 apiId 兜底首条=V2V。探针：`HappyWan (I2V) · 免费２次` 修前 group V2V / firstFrame false / refImageMax 10（首帧被降级成参考图、按 V2V 下单错误产物+扣费），修后 I2V / firstFrame true / refImageMax 0。影响 7 个双变体免费 I2V；修后 15 组×2 共 30 条全角后缀变体 **0 误判**。多位数「免费12次」、双空格「·  免费2次」同根因一并覆盖。
- **修 P2 回归（1.0.9 引入）：JPEG 缩略图 SOS 假阴放行重度截断**。1.0.9 的 lastIndexOf(SOS/EOI) 判定被 EXIF 缩略图骗过：缩略图自带 SOS+EOI 时，主图在主 SOS 前截断仍 ACCEPTED（1.0.8 尾检查能拒）。现在走主标记链、按段长跳过 APPn/COM 载荷找主 SOS，再要求其后存在真 EOI。三方对照（audit-115 独立电池）：截断 pre-SOS 修前 PASS 修后 THROW；完整/尾填充/progressive 双 SOS/填充字节/5KB trailer 全放行，无新假阳。
- **修 P3：tool_calls index 缺失/非数字时续片落新槽**。单调用被拆成两条坏调用、NaN 槽被静默丢。现在并入最后一个已有槽（上游恒带数字 index，仅畸形流受益）。
- **留档（固有歧义/既有取舍，不修）**：工具名旧片重发（"do_it"+"do_"）与前缀真分片（"ab"+"a"）形态相同无信号可区分——有序 SSE 下保留拼接是合理赌注，上游实测形态是每帧全量重发（相等 no-op 已覆盖）；AVIF 字节谎报 .png 文件名属既有 trust-the-name 取舍（sniff 路径已明确拒）。
- **核验干净（audit-115 逐文件）**：ossPut 连接期 guard 在 ECONNREFUSED/TLS 拒/挂死三路径均即时退出、0 个 Timeout 句柄残留；WS CONNECTING 态 close 真断开服务端 TCP、0 句柄残留；PNG chunk 链不被数据内假 IEND 骗、零长 chunk 不死循环；sseFromPayload n>1/缺 index/null finish_reason 兜底正确。
- **回归**：`node --test` 从 139 个用例增至 **141 个，141 通过 / 0 失败**（新增：specOf 全角/多位数/双空格后缀矩阵、tool_calls index 角落；JPEG 缩略图 SOS 用例并入既有结构矩阵）；`node scripts/check.mjs` 70 / 0。

## 1.0.9 — 2026-12-11

第七轮全面自检（独立子代理 audit-111 活代码审计 + 主会话复核 + stdin/本地 TLS 探针复现）。重点抓第六轮修复自身引入的回归：命中 2 处 P2 回归 + 7 处 P3，全部先复现再修。

- **修 P2 回归（1.0.8 引入）：ossPut 外层 guard 误杀活跃上传**。第六轮为兜连接/TLS 挂死加的计时器是「总时长」语义，与 socket idle 语义冲突：慢速上行的大文件在活跃传输中也会被 60s 总闸杀掉。探针：8MB 活跃上传 timeoutMs=1000，旧代码 1004ms 被杀（握手早已完成）；audit-111 独立 32MB 节流探针同证（OLD TIMEOUT@428ms / NEW 200@405ms）。现在 guard 只管连接阶段：secureConnect 即释放（keep-alive 复用按 connecting=false 识别），传输中交回 idle 语义；TLS 握手挂死仍 301ms 准时兜底（timeoutMs=300）。
- **修 P2 回归（1.0.8 引入）：截断检测误拒合法带尾填充图片**。钉死「JPEG 末 2 字节 FFD9 / PNG 末 8 字节 IEND」把相机尾部填充、motion photo 的 MP4 trailer 当截断拒掉；4KB 窗口版对 MB 级 trailer 仍误拒，且缩略图 EOI 会骗过尾扫假阴放行截断图。现在按结构判定：PNG 走 chunk 链找 IEND（IEND 后任意 trailing 放行）；JPEG 要求 EOI 出现在最后一个 SOS 之后（EXIF 缩略图 EOI 在 APP1 里不算主图完整，熵数据里 FF 必被字节填充）。矩阵探针：clean/小填充/5000B trailer 全放行，截断/缩略图假阴全拒。
- **修 P2（audit-111）：SSE 工具名前缀真分片被静默丢弃**。第六轮智能合并的隐式 else 把「新片是已累积名前缀」的真分片（"ab"+"a"）丢掉。现在合并规则重写：相等=全量重发 no-op；新片包含已累积=覆盖；其余一律拼接。矩阵：do_+it→do_it、全量×2→get_weather、累积 do_+do_it→do_it、前缀 ab+a→aba 全过。精确重复真分片（"a"+"a"）与全量重发不可区分，属固有歧义留档。
- **修 P3：sseFromPayload 兜底分支 n>1 丢 choice**。stream:true 上游回裸 JSON 时只发 choices[0]（aggregateChat 已分桶但这里没跟上）。现在全量映射。
- **修 P3：CDP WebSocket open 超时/失败不 close**。reject 时 socket 还在 CONNECTING，登录轮询每轮泄漏一个 pending 连接。现在失败路径统一 close。
- **修 P3：AVIF/AVIS 被当 mp4 上传**。ftyp 品牌补 avif/avis→avif，走 UNSUPPORTED_MEDIA 明确拒（站点不接受 avif），不再当 video/mp4 上传废掉参考图。
- **修 P3：DDESIGN_DEBUG=0 反而打开日志**。非空字符串 truthy；现在只认 "1"。
- **修 P3：全角数字免费后缀不认**。「· 免费２次」剥离正则补全角数字（modelKnown/apiIdOf 两处）。
- **修 P3：二进制参考同字节不去重**。refSourcesOf 对 Buffer/Uint8Array 按 sha256 内容指纹去重，顺带清掉归一化后的死分支。
- **闭环留档项 P3-12：变体规格差异核对**。只读拉取实时目录（零扣费），5 组 × V2V/I2V 共 10 条的 durations/promptMax 与静态表 **0 处不一致**——站点确实按 gameplay 分别下发约束，静态逐变体规格正确，无需修。
- **回归**：`node --test` 从 133 个用例增至 **139 个，139 通过 / 0 失败**（新增：结构截断矩阵、AVIF、sseFromPayload n>1、工具名前缀分片、TLS 握手挂死、DDESIGN_DEBUG 门控；二进制去重/全角后缀并入既有用例）；`node scripts/check.mjs` 70 / 0。
- **未修留档**：精确重复真分片与全量重发的固有歧义（需上游「仅首片带 id」类信号区分）；ossPut「活跃慢传 >timeout 仍完成」的单元测试在本机不可移植（localhost 内核缓冲吸收整个 body 使客户端 idle，探针证据见 KNOWN_ISSUES #176）；截断检查只作用于 base64/data-URL 路径（URL 下载与裸 Buffer 不做，设计取舍）。

## 1.0.8 — 2026-12-11

第六轮全面自检（独立子代理 audit-109 活代码审计 + 主会话复核 + stdin 探针复现）后的补丁。先复现、再修、再回归。

- **修 P2：用户取消后 GET 仍重发真实请求**。`sleep()` 只挂 abort 监听，signal 已 aborted 时监听永不触发，300ms 后照常重发；宿主注入 fetch 把 abort 包成普通 Error 时必现。现在 `sleep` 前置检查 + 重试分支前检查 `signal.aborted`。复现：修前取消后 fetch 次数=2，修后=1。
- **修 P2：取消被误分类成 NETWORK/503/retryable**。catch 包装不看 `signal.aborted`，宿主会重试一个已被用户取消的请求。现在统一按 ABORTED(499) 报。
- **修 P2：参考图跨字段不去重**。同一张图同时放 `image` 与 `image_url`（OpenAI 风格客户端常见）被算成两张：上限 1 的模型假 400，上限内重复上传两份素材。现在 `refSourcesOf` 归一化后按值去重保序（图/视频各自）。
- **修 P2：浏览器登录 CDP `/json` 裸 fetch 无超时不可取消**。调试端口接受连接但不响应时登录循环永久停摆，浏览器窗口与临时 profile 泄漏。现在 5s 超时 + 合并调用方 signal。
- **修 P3：HEIC/HEIF 参考图被当 mp4 视频上传**。`sniffExt` 的 ftyp 分支只认 qt/isom，heic/heix/mif1/msf1 等品牌全落 mp4。现在 HEIC 系品牌认成图片 heic，`extOf` 补 image/heic 分支。
- **修 P3：urlencoded 字符串体被静默丢成 {}**。JSON 解不开就报「prompt 必填」，同内容 Uint8Array 体却能解析。现在按表单解（含重复键收数组），无 content-type 但形如 k=v& 也认。
- **修 P3：multipart 丢 `seconds` 字段**。JSON 体支持、multipart 不支持，时长静默回落 5s。现在字段表补齐。
- **修 P3：base64 截断检测形同虚设**。原长度不等式对截断恒假。现在重编码比对挡损坏/错位截断，PNG IEND / JPEG FFD9 收尾标记挡 4 字符整倍数截断（那种截断仍是合法 base64，只能靠格式收尾识破）。
- **修 P3：data URL 带参数被拒**。`data:image/png;charset=utf-8;base64,…` 原来 EMPTY_MEDIA。现在正则放宽，mime 取首参数前部分。
- **修 P3：ossPut 连接建立阶段不受超时约束**。`request.setTimeout` 是 socket 连上后的 idle 语义，不可路由 IP / TLS 握手挂死时 300ms 超时实测 5s 才报。现在外层独立计时器兜住整个上传生命周期（实测 400ms 超时 ~405ms 触发）。
- **修 P3：签到进行中的并发 usage 把旧余额缓存 60s**。actionHook 只在动作开始失效一次。现在 checkin / claim-all 结束后 finally 再失效（对齐 checkinHook）。
- **修 P3：`expiring.pointCount=0` 时卡片显示「0 个今天到期」**。现在 >0 才显示。
- **修 P3：`aggregateChat` 只聚合 choices[0]，n>1 其余分支静默丢**。现在按 choice.index 分桶聚合。
- **修 P3：带「· 免费N次」后缀的展示名直接 404**。`modelKnown` 拒而 `specOf` 收。现在 `apiIdOf`/`modelKnown` 先剥后缀再查，与 specOf 对齐。
- **修 P3：工具名拼接可能翻倍**。上游若每帧重复全量 name，`+=` 拼成 `get_weatherget_weather`。现在智能合并：新片包含已累积内容则覆盖，真分片仍拼接。
- **加固：confirm 失败素材残留可排查**。站点无删除端点，confirm 失败时把 orphanFileId 带进错误 payload。
- **卫生：失败请求诊断日志默认静默**。原来每个失败请求都往宿主日志写一行；现在 `DDESIGN_DEBUG=1` 才打开（README 环境变量表已补）。删除 `bodyOf` 死代码与 points.mjs 无意义 catch；filesToSources 错误文案补 bmp/heic。
- **测试卫生**：login 弱断言改 sha256 独立重算；OSS 签名测试从「只验格式」升级为对照 OSS V1 规范重算 stringToSign 签名值；`readResponseText` 看门狗补专测（导出 + 挂死流 60ms 触发）。
- **回归**：`node --test` 从 117 个用例增至 **133 个，133 通过 / 0 失败**；`node scripts/check.mjs` 70 / 0。
- **未修留档**：同 apiId 的 V2V/I2V 变体规格差异（MiniMax H3 promptMax 5000/2000、Wan2.7/2.6 durations 等 5 组）需下一轮拿实时目录快照核对，本轮零真实请求未验证站点是否按 apiId 统一下发约束。

## 1.0.7 — 2026-12-11

第五轮全面自检（独立子代理 audit-107 活代码审计 + 主会话复核 + stdin 探针复现）后的补丁。先复现、再修、再回归。

- **补契约铁律：工厂接宿主注入的 `options.fetch`**。原来 `DDesignPlugin()` 忽略入参、全站请求裸用 `globalThis.fetch`，与宿主的代理 / CA / 隔离策略脱节。现在工厂捕获 `options.fetch`，随实例闭包挂到 `credential.fetcher`，http / 媒体下载 / loader 透传统一走 `credential.fetcher ?? globalThis.fetch`。
- **修 P1：fetch 注入做成实例级，杜绝跨实例覆盖**。第一版注入挂在模块级单例上，同进程多实例（网关 / GUI / 重载）后建实例赢者通吃，一次无注入的实例化还会把所有已注入实例复位回 `globalThis.fetch`。现在注入是实例闭包（`withFetcher` 挂凭据），双实例探针证实 A/B 各走各的出口、无注入实例不影响已注入实例。
- **修 P2：动态目录文本条目缺顶层 `toolcall`**。只写 `capabilities.toolcall` 在部分宿主路径下静默为假（BUG #148 同款）。现在文本 / 媒体条目顶层都写 `toolcall`，check.mjs 增加顶层布尔断言。
- **修 P2：流水到期日字段兜底**。`readRecords` 只认站点历史拼写 `gmtExpiredlid`，上游一旦改名到期日恒 null。现在 `gmtExpiredlid ?? gmtExpired ?? gmtExpire` 三级兜底，测试补 `expiresAt` 断言（原来只测 desc，假绿）。
- **修 P3：loader 透传路径不带登录态**。非 chat/media 的 URL（如 `/models`）原来裸透传，站点按匿名处理。现在透传也带 cookie / csrf、删 authorization。
- **修 P3：`aggregateChat` 乱序 / 缺 index 的 tool_calls 分片产生稀疏数组**。`JSON.stringify` 出 `[null,…]`。现在聚合结束压实成稠密数组。
- **加固：站内请求整段读取也防空闲挂死**。`request()` 的 `response.text()` 原来无保护，首字节后上游挂死会永久等。新增 `readResponseText`（30s 空闲即 cancel + TIMEOUT）。
- **回归**：`node --test` 从 113 个用例增至 **117 个，117 通过 / 0 失败**（新增：注入出口被使用、双实例隔离、透传带 cookie、稀疏 tool_calls 压实、expiresAt 双字段）；`node scripts/check.mjs` 70 / 0。
- **未修留档**：`filterSseStream` 对「被跳过事件后无空行直接跟 data」的非规范流会吞正文（SSE 规范要求空行分隔，站点实测规范）；签到 / claim-all 并发无去重（站点 finishTask 幂等，不重复扣豆，仅重复 POST）；config 静态模型无 `status`（契约未强制）；TEXT_MODELS cost 字段与 csrf 两路编码仍按 1.0.6 留档。

## 1.0.6 — 2026-12-11

第四轮全面自检（独立子代理审计 + 主会话逐文件复核 + stdin 探针复现）后的补丁。先复现、再修、再回归。

- **修 P1：V2V 模型带参考图被误判成首帧**。`handleVideo` 原来把通用 `image` / `image_url` / multipart 第一个文件一律当首帧，V2V（`firstFrame:false`）模型收到参考图直接 400 `UNSUPPORTED_FIRST_FRAME`，等于「视频参考」能力对 15 个 V2V 模型全废。现在按模型规格分流：`firstFrame:false` 时通用图进参考图队列；显式 `first_frame_image` 仍按首帧处理（不支持就报错，不悄悄降级）。复现：V2V + `image:["https://…/ref.png"]` 修前 400、修后正常进入上传链路。
- **修 P2：数字字符串 `"429"` 被误标成额度耗尽**。两处：`upstreamErrorFromText` 用派生状态判 quota（`byCode===429`），`request()` 的 `creditExhausted` 把裸 HTTP 429 一律当欠费。普通限流因此被改写成「余额不足」并打 `credit:"exhausted"`。现在新增 `isQuotaCode()`（只认 QUOTA_CODES），`creditExhausted` 只看额度码 / 文案 / 402，裸 429 保留原文案。
- **修 P2：`errorResponse` 的 403 / 5xx 缺 `x-magpie-sign-in: kept`**。chat 路径早已补上，媒体 / 堆豆共用的 `errorResponse` 漏了，模型权限错误与站点故障可能被宿主当成登录失效摘账号。现在与 chat 路径一致。
- **补 P2：SSE 流空闲看门狗**。上游首字节后挂死时 `reader.read()` 永远等下去。新增 `readWithIdle`（120 秒无任何字节即 cancel + 报错），首块与后续 pull 都走它；站点的 ping/heartbeat 会正常重置计时。
- **修 P3：`waitForTask` 轮询间隔不可取消**。裸 `setTimeout` 让用户取消后最多再白等一个 interval（视频 3 秒）。改 `abortableSleep`，取消立刻抛 `ABORTED`。
- **修 P3：浏览器登录 profile 清理在 Windows 上可能失败**。`taskkill` 是异步的，300ms 后 Chrome 可能还锁着文件，`rmSync` 一次失败就永久泄漏临时目录。现在最多重试 4 轮。
- **修 P3：裸 base64 的 GIF / BMP 参考图被拒**。`sniffExt` 只认 PNG/JPEG/WebP/MP4/MOV，GIF/BMP 落 `bin` 被 `UNSUPPORTED_MEDIA` 拦掉，与站点接受范围不符。现在按 magic bytes 补齐。
- **补契约：免费标记进 `free` 字段**。站点声明 `freeCount>0` 的媒体模型原来只在展示名里带「· 免费N次」，宿主的免费徽章读的是 `free` 字段。现在 `config` 与 `provider.models` 两处都按厂商声明写 `free: true/false`。
- **修 P1（独立审计）：外部参考图 URL 的状态码泄漏成插件状态码**。CDN 防盗链 / 签名过期回 401 时，`bytesOf` 把外部 401 塞进 `DesignError.status`，`errorResponse` 原样保留且不带 kept——一张图能把整个堆友账号打成登录失效。现在外部下载失败不带外部 status（统一 502 + kept），错误文案保留外部状态供排查。
- **修 P2（独立审计）：`{url}` 对象参考素材半支持**。`firstMedia` 把 `{url}` 归一化成字符串，但参考列表里还是原始对象，`filter` 去重比不相等：I2V 单张首帧被重复算成额外参考报「最多带 0 张」，V2V 对象参考直接 `EMPTY_MEDIA`。现在 `refSourcesOf` 统一归一化，`bytesOf` 也认 `{url}`。
- **修 P2（独立审计）：参考图下载没有自己的超时**。CDN 挂死时生成请求永久挂起（站内请求有 30s 超时，唯独外部下载没有）。现在 `bytesOf` 自带 30s 超时（`AbortSignal.any` 合并调用方 signal），超时按 `TIMEOUT` 503 报。
- **修 P2（独立审计）：multipart 视频请求丢字段**。`reference_videos` / `video` / `ref_video` 字符串、显式 `first_frame_image` / `last_frame_image` / `last_frame_url`、`video` 文件字段原来全不收。现在与 JSON 体同契约；multipart 文件按 magic / MIME 分图 / 视频类别，视频文件进参考视频而不是被当首帧。
- **修 P3（独立审计）：V2V 只传尾帧报「尾帧必须和首帧一起传」**。模型首尾帧都不支持时这是死路引导。现在先判「支不支持」再判「配对 / 必填」，报 `UNSUPPORTED_LAST_FRAME`。
- **修 P3（独立审计）：用量 / 目录缓存键只取 cookie 尾 32 字符**。尾段相同的两个账号会串余额 / 串目录。现在改全 cookie 的 sha256 指纹（与 `accountIdOf` 同款）。
- **修 P3（独立审计）：错误形状两路径不一致**。`errorResponse` 的裸 403/404/401/429 type 仍是 `upstream_error`；chat 路径额度改写不带 `credit:"exhausted"`。现在两边同形状（403 permission_error / 404 model_not_found / 额度打 credit 标记）。
- **修 P3（独立审计）：数组错误信封 / 纯思维链被当空回复**。`[{code:"CE-011"}]` 原来整段 502「空回复」；只有 `reasoning_content` 的回复也被判空。现在逐个数组元素认错误信封，思维链计入有效内容。
- **修 P3（独立审计）：未知 MIME 的 multipart 文件瞎兜底成 png**。GIF 字节被标 `image/png` 上传。现在按 magic bytes 定扩展名，认不出直接 `UNSUPPORTED_MEDIA`。
- **加固（独立审计）**：CDP `readCookies` 的 WebSocket open 补 10s 超时、message 的 `JSON.parse` 包 try/catch（畸形帧不再崩宿主进程）；`sleep()` 正常 resolve 移除 abort 监听；已取消的登录不再 spawn 浏览器；非流式整段读取也走空闲看门狗；`assertMediaName` 文案与扩展名白名单对齐。
- **回归**：`node --test` 从 93 个用例增至 **113 个，113 通过 / 0 失败**；`node scripts/check.mjs` 70 / 0。

## 1.0.5 — 2026-12-10

第三轮全面自检（独立代码审计 + stdin 探针复现）后的补丁。先复现、再修、再回归。

- **修 P1：两个 I2V 变体被两条校验规则锁死**。站点目录里 `Seedance 2.5 (I2V)`、`海螺2.3 (I2V)` 的 `firstFrameConfig` 为 `null` / `isShow:false`，插件却把它们标成 `firstFrame:false`；旧逻辑既要求 I2V 必须有首帧，又拒绝 `firstFrame:false` 的模型收首帧，导致怎么传都 400。现在只有 `firstFrame:true` 的 I2V 才强制首帧，`firstFrame:false` 的变体可纯 prompt 出片，传首帧仍按 `UNSUPPORTED_FIRST_FRAME` 拒绝。
- **修 P1：multipart 里的字符串 `image` / `images` 被静默丢掉**。宿主把带图请求转成 multipart 时，参考图可能是普通字符串字段而不是文件；旧解析只认 `image_url` / `image_urls`，结果带参考图的请求变成纯文生图，不报错但出图不对。现在字符串参考图也进入上传链路。
- **修 P1：`stream:true` 但上游回 JSON 时丢 `tool_calls` / 空回复报 200**。非流式路径已有空回复检查，流式 JSON 分支漏了；`sseFromPayload` 也只拼 content/reasoning，工具调用被丢掉。现在空回复同样 502，`tool_calls` 原样进 delta，`finish_reason` 兜底为 `tool_calls`。
- **修 P1：签到未发豆却把 `pointCount` 记成到账**。`claimDaily` 在 `givePoint:false` 时仍返回 `credit:80`，`checkin` / `claim-all` 会把没到账的堆豆算进本轮合计。现在只有 `granted:true` 才累计。
- **修 P2：字符串业务码在 chat 路径降级成 502**。HTTP 200 信封里的 `CE-001` / `CE-011` / `PL-004` 原来 `Number()` 后变 NaN，走 502；媒体路径却按 404 处理，同一个错误两种语义。新增 `statusOfCode()` 统一映射，chat / 媒体 / 堆豆共用一张表。
- **修 P2：裸 base64 参考图 100% 被拒**。没有文件名 / MIME 时 `extOf` 返回 `bin`，`assertMediaName` 直接 `UNSUPPORTED_MEDIA`，与文档宣称支持裸 base64 矛盾。现在按 magic bytes 识别 PNG / JPEG / WebP / MP4 / MOV 并补扩展名。
- **修 P2：签到 / 刷新后用量卡片仍显示旧余额**。用量缓存 60 秒，但 `checkin` / `claim-all` / `refresh` 成功后没有失效缓存。现在这些动作与 `checkinHook` 都会清掉对应账号的缓存。
- **修 P3：任何 429 都被改写成「余额不足」**。普通限流也被打上 `credit:"exhausted"`，误导宿主与用户。现在只有额度类 code / 文案 / payload 才改写并打标记，普通 429 保留站点原文案。
- **修 P3：必失败请求先上传素材再校验**。prompt 超长、参考超限、首尾帧不合法时，旧逻辑先把图传到站点再报错，浪费请求并留下孤儿素材。现在图片 / 视频都在上传前跑同一套 `checkImageInput` / `checkVideoInput`。
- **修 P3：浏览器登录临时目录可能泄漏、verify 每秒一次**。浏览器自己退出时 `closed=true` 会跳过 profile 清理；登录轮询固定 1 秒，5 分钟约 600 次 verify。现在 close 幂等且 finally 必清理，轮询退避到 5 秒。
- **健壮性**：OSS PUT 响应流补 `error` / `aborted` 监听，避免 Promise 挂死；`readChatPayload` 兼容上游直接回 JSON 数组；`REQUEST_CODES` 补 `PROMPT_TOO_LONG` / `MISSING_REFERENCE`。
- **回归**：`node --test` 从 80 个用例增至 **93 个，93 通过 / 0 失败**；`node scripts/check.mjs` 70 / 0。

## 1.0.4 — 2026-12-10

第二轮全面自检（文档审计 + 运行时审计）后的补丁。先复现、再修、再回归。

- **修 P0：签到零发放却上报 `outcome:"done"`**。上游 `givePoint:false` 时插件虚报签到完成，宿主按契约当天不再重试，用户白丢 80 堆豆。`not_granted` 现在单独返回 `ineligible` + 明确文案；只有真发放或已签到才报 `claimed` / `done`。
- **修 P1：`claimDaily` + `claimAll` 重复 POST 每日签到**。领取后（无论是否真发豆）把快照里的每日任务标成已处理，同一次调用不再打第二遍 `finishTask`，文案也不会把「每日登录」算两次。
- **修 P1：模型目录约束形同虚设**。图片模型的 `promptMax` / `uploadMax` / `uploadRequired`、视频模型的 `refImageMax` / `refVideoMax` 现在在出网前校验；视频分别统计图片/视频参考，不再用一个图片上限兜底。超限直接 400，不发必失败的单。
- **补 P2：`action` 接受 `checkin` / `quota` 别名**，用量卡片新增独立「每日签到」按钮；宿主若按固定 id 调用不再报「未知操作」。
- **文档校准**：免费视频模型补全为 7 组 / 14 个 id（`HappyWan Prime`、`HappyWan` 也在内）；视频端点写清插件 loader 的 `/videos/generations` 与宿主 `/v1/videos` 限制的区别；文本单价范围、`index.mjs` 模型数注释、`tests/` 用例数全部按代码实测改正。
- **误报核查**：审计怀疑 `HappyHorse 1.1` 的 35 位 `publicId` 是假 id；带登录态直查站点模型目录确认 V2V / I2V 两条目录都真实返回 `532b5982430211f18f2e00163e00a7ab123`，保留不改。
- **回归**：`node --test` 从 75 个用例增至 **80 个，80 通过 / 0 失败**；`node scripts/check.mjs` 70 / 0；`magpie provider test ddesign` ✓ chat；原始 SSE 流正常；插件重载后网关 chat 200、未知模型 404。

## 1.0.3 — 2026-12-10

3 份独立审计 + 运行时探针复现后的一轮 bug 修复。全部先复现、再修、再回归。

- **修 P0：同 apiId 的 I2V 变体被当成 V2V**。`specOf` 原来按展示名精确匹配，但宿主传的是展示 **id**（`HappyWan (I2V)`），而免费模型的 `name` 带「· 免费2次」后缀，于是 7 条免费 I2V 全部落到 V2V 规格（实测错配 7 / 41）。改为 id 优先 → 名字 → 前缀 → apiId 兜底，错配降为 0 / 41。
- **修 P0：上游 5xx 被吞成 200 空回复**。loader 原来不看 `response.ok`，也不检查 200 信封里的业务错误，上游 500 / 403 / 200+`success:false` 全部变成宿主眼里的「成功但没内容」。现在 `!response.ok` 原样上抛（5xx→5xx、403→403+`x-magpie-sign-in: kept`、401→`sign_in_required`、429→429+`Retry-After: 60`），200 信封有错误码时按错误处理，非流式聚合出空 content 且无 `tool_calls` 时给 502 `empty_content`；流式先看首块，是错误帧就改成错误响应。
- **修 P0：活动页按钮点了报错**。`action({id:"activity"})` 里写的是小驼峰 `activityUrl`，import 的却是 `ACTIVITY_URL`，一点就 `ReferenceError`。改为返回 `{ message, url }`。
- **修 P0：视频首帧取到空数组**。`body.image ?? ...` 遇上解析器留下的 `[]`（truthy）不会短路，会把空数组当首帧传给 `bytesOf` 抛 `EMPTY_MEDIA`。新增 `firstMedia()` 按「真有内容」取值，同时支持 `image: ["u1","u2"]` 取第一张当首帧、其余当参考图。
- **修 P0：任务 id 缺失时静默轮询到超时**。图片/视频下单没拿到 `publicId` 就直接 502 `NO_PUBLIC_ID`（原来会 `?publicId=null` 空转到 600 / 900 秒再报一句笼统的失败）；轮询完成但没有产物给 502 `TASK_EMPTY`。
- **修 P0：额度用完不成 429**。站点常把「余额不足」放在 HTTP 200 的信封里，原来只按上游状态码分层，网关会当普通故障按 failRate 指数重试。现在按 code / 文案识别额度类失败并统一映射 429 + `Retry-After`，`retryable` 置 false。
- **I2V 模型没首帧直接 400**（`MISSING_FIRST_FRAME`）：原来会发一张必失败的单、白扣额度。同时校验尾帧必须配首帧、模型不支持首/尾帧时提前拒绝、参考图张数超上限提前拒绝。
- **SSE 过滤改成黑名单**：原来只放行 `event: message`，`event: error` 整条被丢掉，流式请求的错误变成「空回复」。现在只跳过 `meta` / `ping` / `heartbeat` / `keep-alive`，其余原样交给宿主。
- **聚合补 `tool_calls`**：非流式聚合会丢掉分片下发的工具调用，等于把声明过的 `toolcall` 能力作废。
- **签到不再吞登录失效**：`claimAll` 里裸 `catch {}` 会把 401 吞成「今天已经签到」，现在只吞「这个任务不可领」，登录失效 / 取消 / 网络一律上抛。
- **账号 id 不再外泄凭据**：兜底 id 从「Cookie 片段」改成 sha256 指纹；`XSRF-TOKEN` 的 `decodeURIComponent` 加保护（坏转义会让整个用量/签到崩掉）。
- **任务状态判定放宽**：`done` / `failed` 从「只认 FINISHED+SUCCEED」改为大小写无关的状态白名单（SUCCESS / SUCCEEDED / COMPLETED / ERROR / CANCEL / REJECT / STOP / KILLED…），避免任务已完成却永远轮询到超时。
- **浏览器登录不再可能拖崩宿主**：`spawn` 补 `error` / `exit` 监听，浏览器被关掉或启动失败立刻给出可读提示（原来未捕获的 `error` 事件会带走整个 magpie 进程）。
- **素材上传**：裸 base64 增加完整性校验（`Buffer.from` 会静默忽略非法字符，解出半张图只会得到莫名其妙的失败）；OSS 直传支持取消；建单/确认不再重试（POST 重发会重复建单）。
- **HTTP 层**：只有幂等的 GET / HEAD 才重试，预取消的 signal 立即短路。
- **自检加强**：`scripts/check.mjs` 从 67 条加到 70 条，新增第 9 组「行为层」——真的跑一遍 `tests/`，形状对了但行为坏了也算发版失败。测试从 60 个加到 75 个，其中 14 个打桩 `fetch` 跑真实 loader（上游 500 / 403 / 401 / 200+业务错误 / 空正文 / 空内容 / meta-only SSE / 裸 JSON / SSE 过滤 / 错误帧 / 未知模型 / tool_calls 聚合）。
- 文档改正：插件 loader 接 `/videos/generations`，宿主公开的 `/v1/videos/generations` 不存在（404），站点下单端点为 `/api/v1/aigc/records/integrateGenerateVideo`；并如实写上「当前宿主 `/v1/videos` 只认内置视频供应商，插件注册的视频模型暂不经该端点分发」。

## 1.0.2 — 2026-12-10

按 magpie 0.1.5560 契约与站点实测做全面自检后的修复与补全。

- 参考素材：新增站内素材上传链路（`/asset/assetCreate` → OSS STS 直传 → `/asset/assetConfirm`），图片支持 `image`/`images` 参考图（`picFiles`），视频支持首帧 `image`、尾帧 `last_frame_image`、参考图/参考视频。三张图以内本地秒传，不再要求外部可访问 URL。
- 带图请求的两种体：宿主会把带 `image` 的图片请求改投 `/images/edits`（multipart，body 是 Buffer），loader 现在同时接 `/images/generations` 与 `/images/edits`，JSON 与 multipart 都能解析（原来只认 `/generations`，`/edits` 会漏到 `return fetch(...)` 直连上游返回 401「请重新登陆」）。
- OSS 直传改用 `node:https`：宿主进程带 `HTTPS_PROXY`，Bun 的 fetch 会把 `*.aliyuncs.com` 的 PUT 塞进代理，实测 64 秒后 `ECONNRESET`；改为直连后 200。
- 视频分组：`videoGenerateType` 按模型分组传 `I2V` / `V2V`（原固定 `T2V`，I2V 模型会被拒）；同一 `apiId` 的 I2V/V2V 变体按展示名区分，不再互相覆盖。
- 尺寸纠偏：清晰度、比例、张数、时长全部按该模型的 `allowedValues` 取最近合法值（标准图片模型只支持 2K、自由灵感模版只支持 1/2/4/8 张、可灵2.5 只支持 5/10 秒）；模型有分辨率表时不再沿用 agent 传的任意宽高。
- 错误分层：登录失效 401，参数类 400，模型级（`CE-001` / `CE-011` / `PL-004`）404 只搁置该模型，网络与超时 503，取消 499，其余 502；429 文案同时含「余额不足」与「充值」，避免网关按限流指数重试。
- 用量窗口：堆豆是钱包余额、站点没有总额度，窗口改为省略 `used` 并给 `display` / `balance`（原来填 `used:0`，会让余额耗尽的账号在路由里被当成最优账号）；成功缓存 60 秒、失败 5 秒。
- 登录凭据：浏览器登录的凭据写顶层 `key`（原写在 `access`，密钥卡片无法移除），`type` 最后写。
- 模型目录：补 4 个漏掉的免费视频模型（`HappyWan Prime`、`HappyWan` 的 V2V 与 I2V），并给 41 个媒体模型补上各自的 `resolutions` / `ratios` / `genCounts` / `durations` / `firstFrame` / `lastFrame` / `refImageMax` / `refVideoMax` 约束字段。
- 能力声明：`config` 的 `modalities` 与 `provider.models` 的 `capabilities` 五类（text / image / audio / video / pdf）全部写全；媒体模型 `status` 由 `beta` 改为 `active`，`limit.context` 用站点真实提示词上限（不再写 1）。
- 性能：媒体目录加 5 分钟缓存（原来每出一张图都先拉一次全量目录），用量 60 秒缓存。
- 自检：新增 `scripts/check.mjs`（67 条契约断言，退出码即结果）与 22 个新测试（素材上传签名、尺寸纠偏、错误分层、视频分组、用量形状），共 52 个测试。

## 1.0.1 — 2026-12-07

- 插件显示名由「堆友 D.DESIGN」改为「堆友」（功能不变）。

## 1.0.0 — 2026-12-07

首个版本。

- 登录：浏览器登录（Chrome / Edge / Brave / Chromium 自动探测、CDP 读 Cookie）与粘贴 Cookie 两条路；账号 id 用站点 `userId`，多账号互不覆盖。
- 模型：文本 12 个（逐个实测可用）、图片 7 个、视频 30 个（V2V 13 + I2V 17）；同名视频按分组区分 id。
- 生成：图片与视频生成走 `integrateGenerate`，支持 `size` / `n` / `duration`，按模型约束换算比例与清晰度，轮询到完成。
- 签到：每日签到 80 堆豆，已签到时返回 `done`。
- 任务 / 活动：读取站内任务列表，一键领取已达成任务的奖励；活动页入口。
- 用量：剩余堆豆、今日到期、可领任务数；卡片按钮：领取任务与签到奖励 / 打开活动页 / 刷新堆豆。
- 错误处理：401 标记登录失效；5xx 与网络错误自动重试一次；生成任务不重试，避免重复建单。
- 免费标注：视频模型的 2 次免费额度写进模型名（`· 免费2次`），README 单列免费可用清单。
