# 更新记录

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
