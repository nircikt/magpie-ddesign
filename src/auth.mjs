// auth 钩子：登录、用量、请求转发、卡片按钮、每日签到。
//
// 这里的每个动作都是"账号持有人自己在网站上做的那一步"：
// 读余额 / 读任务 / 点签到 / 领取已经达成的任务奖励。
// 问卷、认证、体验类任务只领取站点已经判定完成的奖励，不代做内容。

import { createHash } from "node:crypto"
import { ACTIVITY_URL, AGENT_BASE, WEB_BASE } from "./context.mjs"
import { accountIdOf, csrfOf, readCredential } from "./credential.mjs"
import { DesignError, errorResponse, isSignInError, isQuotaCode, statusOfCode, CREDIT_WORDS, RATE_LIMIT_SIGNALS, chatErrorResponse, isAbortError } from "./http.mjs"
import { browserLogin } from "./browser-login.mjs"
import { claimAll, claimDaily, readBalance, readExpiring, readRecent, readRecords, readTasks, readUser } from "./points.mjs"
import { MEDIA_BY_API_ID, MEDIA_BY_ID, MEDIA_MODELS, TEXT_BY_API_ID, apiIdOf, bareModelName } from "./models.mjs"
import { aggregateChat, filterSseStream, readChatPayload } from "./sse.mjs"
import { createImage, createVideo, checkImageInput, checkVideoInput, specOf, waitForTask, mediaUploadLimits, cookieKeyOf, cacheSet, raceSignal } from "./media.mjs"
import { fetcherOf, withFetcher } from "./fetch-impl.mjs"
import { sniffExt, uploadAssets } from "./asset.mjs"

export async function verifyCookie(cookies, { signal } = {}, fetcher = null) {
  const credential = { cookie: cookies.cookie, csrf: cookies.csrf }
  credential.fetcher = typeof fetcher === "function" ? fetcher : null
  try {
    // 登录校验限时：卡片「验证中」不能挂 30s×2；只读 GET 用短超时、不重试（audit-24 D26）。
    const user = await readUser(credential, { signal, timeoutMs: 10_000, retries: 0 })
    if (!user?.userId) return { ok: false, error: "登录成功但没读到账号信息，请重试一次" }
    // 余额接口只是热身：它的瞬时 500/超时不该把已验证的登录判失败（粘贴 Cookie 路径根本不读余额）。
    // 只有登录态错误才上抛，其余最坏努力忽略，两条登录路径口径一致（audit-141 P3-4）。
    try { await readBalance(credential, { signal }) } catch (balanceError) { if (isSignInError(balanceError)) throw balanceError }
    return { ok: true, account: user }
  } catch (error) {
    if (isSignInError(error)) return { ok: false, error: "还没有登录完成" }
    return { ok: false, error: String(error?.message ?? error) }
  }
}

function successFromUser(cookies, user) {
  const accountId = accountIdOf(user, cookies.cookie)
  if (!accountId) return null
  const username = String(user?.username || user?.nickName || accountId)
  // 凭据必须放顶层 key（宿主据此生成可移除的密钥卡片）；type 最后写，防被 recordOf 覆盖
  return {
    accountId,
    key: cookies.cookie,
    metadata: {
      cookie: cookies.cookie,
      csrf: cookies.csrf,
      username,
      nickname: username,
      userId: String(user?.userId ?? ""),
      pointAccountId: String(user?.pointAccountId ?? ""),
      avatar: String(user?.avatar ?? ""),
    },
    type: "success",
  }
}

export function methodsHook(fetcher = null) {
  return [
    {
      type: "oauth",
      label: "浏览器登录（手机号 / 扫码）",
      authorize: async () => ({
        url: `${WEB_BASE}/`,
        method: "auto",
        opened: true,
        instructions: "在弹出的浏览器窗口里登录堆友（手机号或扫码）。登录成功后窗口会自动关闭；没装 Chrome / Edge 就用下面的「粘贴 Cookie」。",
        async callback(_value, { signal, onProgress } = {}) {
          const result = await browserLogin({ verify: (cookies, ctx) => verifyCookie(cookies, ctx, fetcher), signal, onProgress })
          if (result.type !== "success") return { type: "failed", error: result.error }
          const success = successFromUser({ cookie: result.cookie, csrf: result.csrf }, result.account)
          if (!success) return { type: "failed", error: "登录成功但账号 id 为空，请重试一次" }
          return success
        },
      }),
    },
    {
      type: "api",
      label: "粘贴 Cookie（没有浏览器时用）",
      placeholder: "XSRF-TOKEN=...; cna=...; JSESSIONID=...",
      async authorize(inputs) {
        const raw = Array.isArray(inputs) ? inputs[0] : inputs
        const cookie = String(raw ?? "").trim().replace(/^cookie:\s*/i, "")
        if (!cookie.includes("=")) return { type: "failed", error: "把浏览器里 d.design 的整段 Cookie 粘进来（F12 → Application → Cookies）" }
        const csrf = csrfOf({}, cookie)
        try {
          const user = await readUser(withFetcher({ cookie, csrf }, fetcher))
          if (!user?.userId) return { type: "failed", error: "这段 Cookie 读不到账号，确认是在 d.design 登录后的 Cookie" }
          const success = successFromUser({ cookie, csrf }, user)
          if (!success) return { type: "failed", error: "账号 id 为空，请重试" }
          return { ...success, key: cookie, metadata: { ...success.metadata, csrf } }
        } catch (error) {
          return { type: "failed", error: String(error?.message ?? error) }
        }
      },
    },
  ]
}

function planOf(teamId, user) {
  const team = String(teamId || user?.teamId || "")
  if (team === "DUIYOU") return "个人版"
  if (user?.teamName) return String(user.teamName)
  if (team) return team
  // 无任何团队信息时不编造「团队版」（V3 描述性兜底，audit-145 P3-9）
  return "未知"
}

const USAGE_OK_TTL_MS = 60_000
const USAGE_FAIL_TTL_MS = 5_000
const usageCache = new Map()
// 卡片刷新/动作后刷新/宿主轮询会并发打同一账号：单飞合并，避免 6 端点 ×N 倍请求（audit-24 D24）。
const usageInflight = new Map()
const SPEND_WINDOW_DAYS = 30

function localDateKey(date = new Date()) {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, "0")
  const day = String(date.getDate()).padStart(2, "0")
  return `${year}-${month}-${day}`
}

function recordTime(record) {
  const value = Date.parse(String(record?.createdAt ?? ""))
  return Number.isFinite(value) ? value : null
}

/** 流水里的正数是发放，负数是消费；只展示花钱，不把签到/任务奖励算成「已用」。
 *  过期扣减（POINT_EXPIRE_DEDUCT / desc 含「过期」）不是消费：算进「已花」会让用户以为
 *  今天花钱买模型，实际是没用的堆豆被清零（audit-24 D2，本账号实测每天一条 -80）。 */
const EXPIRE_ACTION = /EXPIRE|DEDUCT|过期|失效|作废/i

function spendSummary(records) {
  const today = localDateKey()
  const cutoff = Date.now() - SPEND_WINDOW_DAYS * 24 * 3600_000
  let todaySpend = 0
  let windowSpend = 0
  let expired = 0
  let lastSpend = null
  const recent = []
  for (const record of Array.isArray(records) ? records : []) {
    const count = Number(record?.count)
    const cost = Number(record?.costPoint)
    const amount = count < 0 && Number.isFinite(cost) && cost > 0 ? -cost : count
    if (!Number.isFinite(amount) || amount >= 0) continue
    const action = String(record?.actionType ?? "")
    const desc = String(record?.desc ?? "")
    // Expiry/deduction rows are not spending: tracked separately and excluded from the spent totals.
    if (EXPIRE_ACTION.test(action) || EXPIRE_ACTION.test(desc)) {
      const expireTime = recordTime(record)
      if (expireTime != null && expireTime >= cutoff) expired += Math.abs(amount)
      continue
    }
    const time = recordTime(record)
    if (time != null && time < cutoff) continue
    const spent = Math.abs(amount)
    windowSpend += spent
    if (time != null && localDateKey(new Date(time)) === today) todaySpend += spent
    if (time != null && time > Date.now() - 5 * 60_000 && (lastSpend == null || time > lastSpend.at)) {
      lastSpend = { at: time, amount: spent, desc: desc || String(record?.model ?? ""), unit: "堆豆" }
    }
    if (recent.length < 10) recent.push(record)
  }
  return { todaySpend, windowSpend, expired, lastSpend, recent, windowDays: SPEND_WINDOW_DAYS }
}

function usageCacheKey(credential) {
  // 全 cookie 指纹：尾 32 字符相同的两个账号不能串余额（accountIdOf 同款做法）。
  const cookie = String(credential?.cookie ?? "")
  return cookie ? createHash("sha256").update(cookie).digest("hex").slice(0, 16) : ""
}

function invalidateUsage(credential) {
  const key = usageCacheKey(credential)
  if (key) usageCache.delete(key)
}

// 宿主自动签到与用户点按钮可能同时触发：同账号合并成一次领取，避免重复 POST（audit-24 D24）。
// 领取是写操作，共享 promise 不带调用方 signal：取消只影响等待方，不把已发出的领取判失败。
const claimInflight = new Map()
function claimDailyOnce(credential) {
  const key = cookieKeyOf(credential)
  if (claimInflight.has(key)) return claimInflight.get(key)
  const promise = claimDaily(credential).finally(() => { claimInflight.delete(key) })
  claimInflight.set(key, promise)
  return promise
}

export function usageHook(fetcher = null) {
  return async (getAuth) => {
    const credential = withFetcher(readCredential(await getAuth()), fetcher)
    if (!credential.cookie) return { error: "未登录堆友" }
    const cacheKey = usageCacheKey(credential)
    const hit = usageCache.get(cacheKey)
    if (hit && Date.now() - hit.at < (hit.ok ? USAGE_OK_TTL_MS : USAGE_FAIL_TTL_MS)) return hit.value
    if (usageInflight.has(cacheKey)) return usageInflight.get(cacheKey).promise
    const entry = { promise: null }
    entry.promise = (async () => {
    try {
      const [balance, user, tasks, expiring, recent, records] = await Promise.all([
        readBalance(credential),
        readUser(credential).catch(() => null),
        readTasks(credential).catch(() => null),
        readExpiring(credential).catch(() => null),
        readRecent(credential).catch(() => null),
        readRecords(credential, { pageSize: 100 }).catch(() => null),
      ])
      // 过期时间已经过去的不能再算「今天到期」（差值是负数，直接比 <24h 会恒真）
      const expireAt = recent?.pointExpireDate ? Date.parse(recent.pointExpireDate) : NaN
      const dueSoon = Number.isFinite(expireAt) && expireAt > Date.now() && expireAt - Date.now() < 24 * 3600_000 ? recent.pointCount ?? null : null
      const dueToday = expiring?.pointCount ?? dueSoon
      const spend = spendSummary(records)
      // 堆豆是钱包余额，站点没有"总额度"：只给 display/balance，
      // 连 amount 也不给——宿主见到 amount 没 limit 时会自己推算 used，反而算出"已用尽"。
      const windows = [
        // 上游没报余额时不编造 0：显示「余额未知」且不给 balance 字段（O4/V3）。
        balance.amount != null
          ? {
              name: "堆豆",
              balance: balance.amount,
              unit: "堆豆",
              display: `剩余 ${balance.amount} 堆豆`,
              aside: true,
            }
          : { name: "堆豆", display: "余额未知（站点未返回）", aside: true },
        ...(records ? [{
          name: "积分消耗",
          display: `今日已花 ${spend.todaySpend} 堆豆 · 近 ${spend.windowDays} 天 ${spend.windowSpend} 堆豆`,
          detail: spend.lastSpend ? `最近：${spend.lastSpend.desc || "消耗"} -${spend.lastSpend.amount} 堆豆` : `最近 ${spend.windowDays} 天没有扣豆记录`,
          aside: true,
        }] : []),
        ...(spend.expired > 0 ? [{ name: "过期扣除", display: `近 ${spend.windowDays} 天过期 ${spend.expired} 堆豆（不计入已花）`, aside: true }] : []),
        ...(dueToday != null && dueToday > 0 ? [{ name: "今日到期", display: `${dueToday} 个今天到期`, aside: true }] : []),
        ...(tasks ? [{
          name: "任务",
          display: `待完成 ${tasks.filter((task) => !task.finished && task.taskType !== "EVERYDAY").length} / ${tasks.length} 个`,
          aside: true,
        }] : []),
      ]
      const value = {
        plan: planOf(balance.teamId, user),
        user: String(user?.username || user?.nickName || balance.userId || ""),
        signIn: "kept",
        windows,
        actions: [
          { id: "checkin", label: "每日签到（80 堆豆）" },
          { id: "claim-all", label: "领取任务与签到奖励" },
          { id: "activity", label: "打开活动页" },
          { id: "spend", label: "积分明细（含刷新堆豆）" },
        ],
        ...(records ? { spending: spend } : {}),
      }
      cacheSet(usageCache, cacheKey, { at: Date.now(), ok: true, value })
      return value
    } catch (error) {
      const value = isSignInError(error)
        ? { error: "堆友登录已失效，请重新登录", signIn: "expired" }
        : { error: String(error?.message ?? error) }
      cacheSet(usageCache, cacheKey, { at: Date.now(), ok: false, value })
      return value
    } finally {
      if (usageInflight.get(cacheKey) === entry) usageInflight.delete(cacheKey)
    }
    })()
    usageInflight.set(cacheKey, entry)
    return entry.promise
  }
}

function mediaResult(works, extra = {}) {
  return new Response(JSON.stringify({
    created: Math.floor(Date.now() / 1000),
    data: works.map((item) => ({ url: item.url, ...(item.cover ? { cover_url: item.cover } : {}), ...(item.duration ? { duration: item.duration } : {}) })),
    ...extra,
  }), { status: 200, headers: { "content-type": "application/json" } })
}

/** 从请求体里收集参考素材：兼容 OpenAI 图片接口与本站习惯的字段名。
 *  {url} 对象统一归一化成 URL 字符串：firstMedia 取首帧时归一化成字符串，
 *  若参考列表里还是原始对象，filter 去重会比不相等，首帧图被重复当成额外参考。 */
export function refSourcesOf(body) {
  const normalize = (value) => {
    // 非二进制对象：只认 trim 后非空的字符串 url，{url:null}/{url:""}/{url:"   "}/{url:123}/{foo:1}
    // 一律归一为 null 交给 pick filter 丢掉——否则畸形对象穿透计数引发假 TOO_MANY_REFERENCES 或上传崩溃
    // （audit-127 P2-1）；空白 url 与 firstMedia 的 trim 跳过口径对齐（audit-129 P3-5）。
    if (value && typeof value === "object" && !(value instanceof Uint8Array) && !Buffer.isBuffer(value)) {
      const url = typeof value.url === "string" ? value.url.trim() : ""
      return url || null
    }
    // 裸字符串也 trim：空白串归一为 null，URL/base64/data-URL 两端空格不影响去重键
    return typeof value === "string" ? (value.trim() || null) : value
  }
  // 只放行合法形态：非空字符串（URL/base64/data-URL）与二进制（Buffer/Uint8Array）。
  // 裸数字/布尔/NaN 等非对象垃圾也要挡掉——normalize 只归一对象，旧 filter(item!=null&&item!=="")
  // 对 123/true 恒真，会穿透到 bytesOf/uploadAssets 崩溃或误传（audit-129 P3，P2-1 同类残留）
  const pick = (value) => (Array.isArray(value) ? value : value == null || value === "" ? [] : [value]).map(normalize).filter((item) => (typeof item === "string" && item !== "") || Buffer.isBuffer(item) || item instanceof Uint8Array)
  // 跨字段去重保序：OpenAI 风格客户端常把同一张图同时放 image 与 image_url，
  // 不去重的话上限 1 的模型假 400，上限内也重复上传两份素材（audit-109 P2-3）
  const dedupe = (list) => {
    const seen = new Set()
    const out = []
    for (const item of list) {
      // normalize 已把 {url} 归一化成字符串；二进制按内容指纹去重（同字节双写不重复上传）
      const key = typeof item === "string" ? item : Buffer.isBuffer(item) || item instanceof Uint8Array ? `buf:${createHash("sha256").update(item).digest("hex")}` : null
      if (key != null) {
        if (seen.has(key)) continue
        seen.add(key)
      }
      out.push(item)
    }
    return out
  }
  return {
    images: dedupe([...pick(body?.image), ...pick(body?.image_url), ...pick(body?.images), ...pick(body?.reference_images), ...pick(body?.init_image)]),
    videos: dedupe([...pick(body?.reference_videos), ...pick(body?.video), ...pick(body?.ref_video)]),
  }
}

/** 模型名是不是本站认识的：表内展示名、表内 apiId（可能自带 `/`）、站点自己的 32 位 publicId，
 *  或带「· 免费N次」后缀的展示名（与 specOf 的名字解析对齐，audit-109 P3-10）。 */
export function modelKnown(modelId) {
  const raw = bareModelName(modelId)
  if (!raw) return false
  const hit = (value) => MEDIA_BY_ID.has(value) || MEDIA_BY_API_ID.has(value) || TEXT_BY_API_ID.has(value)
  if (hit(raw)) return true
  // 宿主会加 `<provider>/` 前缀；但 apiId 自己也可能带 `/`（moonshot/kimi-k2.7-code），所以两种都试
  const bare = raw.replace(/^[^/]*\//, "")
  if (bare !== raw && hit(bare)) return true
  if (/^[0-9a-f]{32}$/i.test(bare)) return true
  return MEDIA_MODELS.some((item) => item.name === bare)
}

/** 打错的模型名立刻 404，别让它白跑一趟上游（实测要白等 36s 才拿到空回复）。 */
function modelNotFound(modelId) {
  return new Response(JSON.stringify({
    error: {
      type: "model_not_found",
      code: "MODEL_NOT_FOUND",
      message: `堆友没有「${modelId}」这个模型，可用模型见 /v1/models`,
    },
  }), { status: 404, headers: { "content-type": "application/json", "x-magpie-sign-in": "kept" } })
}

/** 宿主会把带图的请求改成 multipart（/images/edits），这里两种体都吃。 */
export async function parseMediaRequest(init) {
  const raw = init?.body
  let headerType = ""
  try {
    headerType = String(new Headers(init?.headers).get("content-type") ?? "")
  } catch {}
  if (raw == null) return { body: {}, files: [] }
  if (typeof raw === "string") {
    try { return { body: JSON.parse(raw), files: [] } } catch {}
    // urlencoded 字符串体（宿主/客户端偶尔用 form 编码）：JSON 解不开就按表单解，
    // 不能静默丢成 {} 再报「prompt 必填」（audit-109 P3-1）
    if (/urlencoded/i.test(headerType) || /^[^=&\s]+=[^&]*(&[^=&\s]+=[^&]*)*$/.test(raw)) {
      try {
        const form = new URLSearchParams(raw)
        const body = {}
        for (const key of new Set(form.keys())) {
          const values = form.getAll(key)
          body[key] = values.length > 1 ? values : values[0]
        }
        return { body, files: [] }
      } catch {}
    }
    return { body: {}, files: [] }
  }
  if (raw instanceof Uint8Array) {
    try { return { body: JSON.parse(new TextDecoder().decode(raw)), files: [] } } catch {}
  }
  try {
    // raw 已是 FormData 实例时不覆盖 content-type：让 Response 自生成 boundary，
    // 否则强制头与重序列化 boundary 不符 → undici 抛 → 静默吞成 {}（audit-123 P3-6）
    const isFormData = typeof FormData !== "undefined" && raw instanceof FormData
    const form = await new Response(raw, { headers: isFormData ? {} : { "content-type": headerType || "multipart/form-data" } }).formData()
    const pickStrings = (...names) => names.flatMap((name) => form.getAll(name)).filter((value) => typeof value === "string" && value)
    const strOf = (name) => {
      const value = form.get(name)
      return typeof value === "string" && value ? value : undefined
    }
    const files = [...form.getAll("image"), ...form.getAll("image[]"), ...form.getAll("images"), ...form.getAll("file"), ...form.getAll("video"), ...form.getAll("video[]")]
      .filter((value) => value && typeof value !== "string" && typeof value.arrayBuffer === "function")
    return {
      body: {
        prompt: strOf("prompt") ?? strOf("input"),
        model: strOf("model"),
        n: strOf("n"),
        size: strOf("size"),
        ratio: strOf("ratio"),
        clarity: strOf("clarity"),
        duration: strOf("duration"),
        seconds: strOf("seconds"),
        image: pickStrings("image_url", "image_urls", "image", "images"),
        reference_images: pickStrings("reference_images"),
        // 视频接口字段：参考视频 / 显式首尾帧，字符串形态也要收（与 JSON 体同契约）
        reference_videos: pickStrings("reference_videos", "video", "ref_video"),
        first_frame_image: pickStrings("first_frame_image"),
        last_frame_image: pickStrings("last_frame_image"),
        last_frame_url: pickStrings("last_frame_url"),
      },
      files,
    }
  } catch {
    return { body: {}, files: [] }
  }
}

/** 把 multipart 里的文件转成上传层能吃的形式（字节 + 带扩展的文件名 + 图/视频类别）。 */
export async function filesToSources(files) {
  const out = []
  const seen = new Set()
  for (let index = 0; index < files.length; index += 1) {
    const file = files[index]
    if (!file?.arrayBuffer) continue
    const bytes = Buffer.from(await file.arrayBuffer())
    // 逐字节相同的文件去重，与 refSourcesOf 的二进制指纹去重同口径（audit-149 A5：multipart 曾重复上传）。
    const fingerprint = createHash("sha256").update(bytes).digest("hex")
    if (seen.has(fingerprint)) continue
    seen.add(fingerprint)
    const type = String(file.type ?? "")
    let ext = /png/i.test(type) ? "png" : /jpe?g/i.test(type) ? "jpg" : /webp/i.test(type) ? "webp" : /gif/i.test(type) ? "gif" : /mp4/i.test(type) ? "mp4" : /mov/i.test(type) ? "mov" : /webm/i.test(type) ? "webm" : ""
    // 未知 MIME 不能瞎兜底成 png：GIF 字节标成 image/png 传上去站点照样拒。
    if (!ext) ext = sniffExt(bytes)
    if (ext === "bin") throw new DesignError("参考素材类型无法识别，只支持图片（png/jpg/webp/gif/bmp/heic）或视频（mp4/mov/webm）", { code: "UNSUPPORTED_MEDIA", status: 400 })
    const name = file.name && /\.[a-z0-9]+$/i.test(file.name) ? file.name : `reference-${index + 1}.${ext}`
    const kind = /^(mp4|mov|webm|m4v)$/i.test(ext) || /^video\//i.test(type) ? "video" : "image"
    out.push({ bytes, name, kind })
  }
  return out
}

async function handleImage(credential, init) {
  const { body, files } = await parseMediaRequest(init)
  if (!body.prompt) return new Response(JSON.stringify({ error: { type: "invalid_request", message: "prompt 必填" } }), { status: 400, headers: { "content-type": "application/json" } })
  if (!modelKnown(body.model)) return modelNotFound(body.model ?? "(空)")
  if (body.n !== undefined && body.n !== null && body.n !== "" && Number(String(body.n).normalize("NFKC")) < 1) {
    return new Response(JSON.stringify({ error: { type: "invalid_request", message: "n 至少是 1" } }), { status: 400, headers: { "content-type": "application/json" } })
  }
  const apiId = apiIdOf(body.model ?? "")
  const { images } = refSourcesOf(body)
  const fileSources = await filesToSources(files)
  // 图片模型不接受视频参考：multipart 里混进的 mp4/mov 会被 filesToSources 标 kind:video，
  // 不能当图片上传下单（白传素材留孤儿 + 必失败的单），与视频链的 kind 分流对齐（audit-147 P2-1）。
  if (fileSources.some((item) => item.kind === "video")) {
    throw new DesignError("图片模型不接受视频参考素材，请改用视频模型", { code: "UNSUPPORTED_MEDIA", status: 400 })
  }
  const sources = [...images, ...fileSources]
  // 先把纯参数校验跑完再上传：prompt 超长/参考图超限的请求不该先把素材传到站点。
  checkImageInput({ apiId, model: body.model, prompt: body.prompt, refCount: sources.length })
  // 站点每模型自己的上传规则（格式/体积/张数）：上传前拦，避免先传后拒留孤儿（audit-24 D11/O2）。
  const limits = await mediaUploadLimits(credential, apiId, { signal: init?.signal })
  const imageCap = limits?.image?.maxCount
  if (Number.isFinite(imageCap) && sources.length > imageCap) {
    throw new DesignError(`这个模型最多 ${imageCap} 张参考图，收到 ${sources.length} 张`, { code: "TOO_MANY_REFERENCES", status: 400 })
  }
  const refs = sources.length ? await uploadAssets(credential, sources, { prefix: "ref", signal: init?.signal, accept: "image", limits }) : []
  const task = await createImage(credential, {
    apiId,
    model: String(body.model ?? ""),
    prompt: String(body.prompt),
    n: Number(String(body.n ?? 1).normalize("NFKC")),
    size: body.size,
    ratio: body.ratio,
    clarity: body.clarity,
    refs: refs.map((item) => item.fileId),
    signal: init?.signal,
  })
  const status = await waitForTask(credential, task.publicId, { intervalMs: 2000, timeoutMs: 600000, signal: init?.signal })
  // 请求张数与实回张数不符时如实标注，宿主/agent 可对账（可能少扣或多扣），不静默放行（audit-147 P3-2）。
  const returned = status.works.length
  const requested = task.params.count
  return mediaResult(status.works, {
    cost: status.costPoint, params: task.params, refs: refs.length, requested, returned,
    ...(returned !== requested ? { warning: `请求 ${requested} 张，站点实际返回 ${returned} 张` } : {}),
  })
}

async function handleVideo(credential, init) {
  const { body, files } = await parseMediaRequest(init)
  if (!body.prompt) return new Response(JSON.stringify({ error: { type: "invalid_request", message: "prompt 必填" } }), { status: 400, headers: { "content-type": "application/json" } })
  if (!modelKnown(body.model)) return modelNotFound(body.model ?? "(空)")
  const apiId = apiIdOf(body.model ?? "")
  const { images, videos } = refSourcesOf(body)
  const fileSources = await filesToSources(files)
  // multipart 里可能混着视频文件：按类别分流，视频文件进参考视频，不能当首帧/参考图。
  const imageFiles = fileSources.filter((item) => item.kind !== "video")
  const videoFiles = fileSources.filter((item) => item.kind === "video")
  // 宿主用 /images/edits 那种 multipart 体时，第一个图片文件默认当首帧——但只对支持首帧的模型。
  // V2V / firstFrame:false 的模型收的是参考图，把第一张图硬当首帧会 400 UNSUPPORTED_FIRST_FRAME。
  // 显式 first_frame_image 永远按首帧处理：模型不支持就该报错，而不是悄悄降级成参考图。
  // 注意不能写 `body.image ?? ...`：解析器会把缺省字段留成 `[]`，空数组是 truthy，`??` 不会短路。
  const spec = specOf(apiId, body.model)
  const firstFromFiles = imageFiles.length ? imageFiles[0] : null
  const explicitFirst = firstMedia(body.first_frame_image)
  const genericFirst = firstMedia(body.image, body.image_url, images[0], firstFromFiles)
  const firstSource = explicitFirst ?? (spec?.firstFrame === false ? null : genericFirst)
  const lastSource = firstMedia(body.last_frame_image, body.last_frame_url)
  const imageRest = images.filter((item) => item !== firstSource)
  const fileRest = firstSource && firstSource === firstFromFiles ? imageFiles.slice(1) : imageFiles
  const videoList = [...videos, ...videoFiles]
  // 上传前先校验首/尾帧、参考数量与 prompt，避免必失败的请求把素材传到站点。
  checkVideoInput({
    apiId,
    model: body.model,
    prompt: body.prompt,
    imageCount: imageRest.length + fileRest.length,
    videoCount: videoList.length,
    hasFirstFrame: Boolean(firstSource),
    hasLastFrame: Boolean(lastSource),
  })
  const limits = await mediaUploadLimits(credential, apiId, { signal: init?.signal })
  const imageCap = limits?.image?.maxCount
  const videoCap = limits?.video?.maxCount
  const imageTotal = imageRest.length + fileRest.length
  if (Number.isFinite(imageCap) && imageTotal > imageCap) {
    throw new DesignError(`这个模型最多 ${imageCap} 张参考图，收到 ${imageTotal} 张`, { code: "TOO_MANY_REFERENCES", status: 400 })
  }
  if (Number.isFinite(videoCap) && videoList.length > videoCap) {
    throw new DesignError(`这个模型最多 ${videoCap} 个参考视频，收到 ${videoList.length} 个`, { code: "TOO_MANY_REFERENCES", status: 400 })
  }
  const [first] = firstSource ? await uploadAssets(credential, [firstSource], { prefix: "first-frame", signal: init?.signal, accept: "image", limits }) : []
  const [last] = lastSource ? await uploadAssets(credential, [lastSource], { prefix: "last-frame", signal: init?.signal, accept: "image", limits }) : []
  const imageUploads = imageTotal ? await uploadAssets(credential, [...imageRest, ...fileRest], { prefix: "ref", signal: init?.signal, accept: "image", limits }) : []
  const videoUploads = videoList.length ? await uploadAssets(credential, videoList, { prefix: "ref-video", signal: init?.signal, accept: "video", limits }) : []
  const imageRefs = imageUploads.map((item) => item.fileId)
  const videoRefs = videoUploads.map((item) => item.fileId)
  const task = await createVideo(credential, {
    apiId,
    model: String(body.model ?? ""),
    prompt: String(body.prompt),
    duration: Number(String(body.duration ?? body.seconds ?? 5).normalize("NFKC")),
    size: body.size,
    ratio: body.ratio,
    clarity: body.clarity,
    refs: [...imageRefs, ...videoRefs],
    imageRefs,
    videoRefs,
    firstFrame: first?.fileId,
    lastFrame: last?.fileId,
    signal: init?.signal,
  })
  const status = await waitForTask(credential, task.publicId, { intervalMs: 3000, timeoutMs: 900000, signal: init?.signal })
  return mediaResult(status.works, { cost: status.costPoint, params: task.params, refs: imageRefs.length + videoRefs.length + (first ? 1 : 0) + (last ? 1 : 0) })
}

/** 从一堆候选里取第一个真正有内容的素材：空字符串、空数组、`{}` 都算没有。 */
export function firstMedia(...candidates) {
  for (const item of candidates) {
    if (item == null) continue
    if (Array.isArray(item)) {
      const hit = firstMedia(...item)
      if (hit) return hit
      continue
    }
    if (typeof item === "string") {
      // 返回 trim 后串：与 refSourcesOf 的 trim 口径一致，否则带空格首帧去重键不等，
      // handleVideo 把单张合法首帧算成额外参考，refImageMax=0 的 I2V 模型假 400（audit-133 P2-2）。
      if (item.trim()) return item.trim()
      continue
    }
    if (typeof item === "object") {
      if (typeof item.url === "string" && item.url.trim()) return item.url.trim()
      if (item.bytes && item.bytes.length) return item
    }
  }
  return null
}

// 上游把真错误塞进 assistant 正文、再把 finish_reason 标成非标准终态时，HTTP 依然是 200：
// 实测 d.design 的 qwen 通道在 token 配额（TPM）超限时会回
//   {"choices":[{"delta":{"content":"{\"error\":{…\"code\":\"rate_limit_exceeded\"}}"},"finish_reason":"error_finish"}]}
// 宿主只认 stop/length/tool_calls，其余一律判失败并抛 `Provider finish_reason: error_finish`——
// 既拿不到 retry-after，也不会退避换号。这类帧必须在插件里归一成真正的错误响应（BUG #535）。
const ERROR_FINISH_REASONS = new Set(["error_finish", "error", "network_error", "upstream_error", "failed", "failure"])
// 可以靠"确有内嵌错误 JSON"之外的语义自证的终态值；其余模糊值必须解析出错误节点才算，
// 免得把上游某个自定义的正常结束标记误判成错误。
const STATED_ERROR_REASONS = new Set(["error_finish", "network_error"])

/** content 里内嵌的错误 JSON（上游把错误当正文下发）。认不出返回 null。 */
function embeddedErrorOf(value) {
  let node = value
  if (typeof node === "string") {
    const text = node.trim()
    if (!text || (text[0] !== "{" && text[0] !== "[")) return null
    try { node = JSON.parse(text) } catch { return null }
  }
  if (!node || typeof node !== "object" || Array.isArray(node)) return null
  // 形态一 { error: {…} }；形态二 { success:false, code, message }
  const inner = (node.error && typeof node.error === "object" && !Array.isArray(node.error))
    ? node.error
    : node.success === false ? node : null
  if (!inner) return null
  const message = inner.message ?? inner.msg ?? inner.detailMessage ?? inner.error_message ?? node.message ?? node.msg
  const code = inner.code ?? node.code
  const type = inner.type ?? node.type
  if (!message && !code && !type) return null
  return { message: String(message ?? ""), code: String(code ?? ""), type: String(type ?? "") }
}

/** finish_reason 非标准终态 → 归一成错误响应；认不出返回 null。 */
function terminalErrorOf(json) {
  const choices = Array.isArray(json?.choices) ? json.choices : []
  for (const choice of choices) {
    const reason = String(choice?.finish_reason ?? "").trim().toLowerCase()
    if (!reason) continue
    if (reason === "content_filter") {
      return chatErrorResponse(400, "堆友上游内容审核拦截（finish_reason: content_filter），换个说法重试")
    }
    if (!ERROR_FINISH_REASONS.has(reason)) continue
    const embedded = embeddedErrorOf(choice?.delta?.content ?? choice?.message?.content)
    if (!embedded && !STATED_ERROR_REASONS.has(reason)) continue
    const detail = embedded ? [embedded.type, embedded.code].filter(Boolean).join("/") : ""
    const message = embedded?.message || `堆友上游返回了错误终态（finish_reason: ${reason}）`
    const rated = RATE_LIMIT_SIGNALS.test(`${embedded?.type ?? ""} ${embedded?.code ?? ""} ${message}`)
    // 限流归 429 + retry-after，让宿主退避/换号；其余按上游故障 502（带 kept，别摘账号）。
    // 两条都不打 credit：账号额度没耗尽，只是这个通道的大请求超限。
    return chatErrorResponse(
      rated ? 429 : 502,
      detail ? `${message}（${detail}）` : message,
      { credit: false },
    )
  }
  return null
}

/** 从上游正文/SSE 首块里认出错误信封；认不出返回 null。 */
export function upstreamErrorFromText(text) {
  const body = String(text ?? "").trim()
  if (!body) return null
  const dataLines = body.split(/\r?\n/)
    .map((line) => (/^data:/i.test(line.trim()) ? line.trim().slice(5).trim() : null))
    .filter((line) => line != null && line !== "" && line !== "[DONE]")
  const candidates = dataLines.length ? dataLines : [body]
  const envelopeError = (json) => {
    if (!json || typeof json !== "object") return null
    // ⓪ 错误终态优先：「choices 在场且非空」的守卫会把内嵌错误帧当正常内容放行（BUG #535）。
    const terminal = terminalErrorOf(json)
    if (terminal) return terminal
    if (Array.isArray(json.choices) && !isEmptyReply([json])) return null
    const rawCode = json.code ?? json.status ?? 0
    const byCode = statusOfCode(rawCode)
    const numeric = Number(rawCode)
    const rawMessage = json.message ?? json.msg ?? json.error?.message ?? (typeof json.error === "string" ? json.error : null)
    const message = rawMessage ?? "堆友返回了错误"
    const bad = Boolean(json.error) || json.success === false || byCode >= 400 || (numeric >= 400 && numeric < 600)
    if (!bad) return null
    const status = byCode >= 400 ? byCode : numeric >= 400 && numeric < 600 ? numeric : 502
    return chatErrorResponse(status, String(message ?? "堆友返回了错误"), { quota: isQuotaCode(rawCode) })
  }
  for (const raw of candidates) {
    let json = null
    try { json = JSON.parse(raw) } catch { continue }
    // 上游也可能把错误信封包在数组里：逐个元素认，别整段当空回复。
    if (Array.isArray(json)) {
      for (const item of json) {
        const hit = envelopeError(item)
        if (hit) return hit
      }
      continue
    }
    const hit = envelopeError(json)
    if (hit) return hit
  }
  return null
}

/** 没有任何有效内容 = 上游的假成功（meta-only SSE 也算）；纯思维链也算有内容。 */
export function isEmptyReply(payload) {
  const chunks = Array.isArray(payload) ? payload : []
  const choices = chunks.flatMap((chunk) => (Array.isArray(chunk?.choices) ? chunk.choices : []))
  if (!choices.length) return true
  return choices.every((choice) => {
    const message = choice?.message ?? choice?.delta ?? {}
    const text = typeof message.content === "string" ? message.content : ""
    const reasoning = typeof message.reasoning_content === "string" ? message.reasoning_content : ""
    const tools = Array.isArray(message.tool_calls) ? message.tool_calls : []
    return !text.trim() && !reasoning.trim() && !tools.length
  })
}

/** 空回复 peek 时已读掉若干块：按序拼回这些块，再接着读剩余流（done 表示 peek 时流已结束）。 */
function replayStream(buffered, reader, done) {
  let index = 0
  return new ReadableStream({
    async pull(controller) {
      if (index < buffered.length) { controller.enqueue(buffered[index++]); return }
      if (done) { controller.close(); return }
      try {
        const chunk = await readWithIdle(reader)
        if (chunk.done) { controller.close(); return }
        if (chunk.value) controller.enqueue(chunk.value)
      } catch (error) {
        controller.error(error)
      }
    },
    cancel(reason) {
      return reader.cancel(reason)
    },
  })
}

// 上游首字节之后挂死（不再吐任何字节）时，裸 await reader.read() 会永远等下去。
// 站点正常时会发 ping/heartbeat，120 秒一个字节都没有基本就是死流。
const STREAM_IDLE_MS = 120_000
export function readWithIdle(reader, idleMs = STREAM_IDLE_MS) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reader.cancel().catch(() => {})
      reject(new Error(`堆友流式响应空闲超时（${Math.round(idleMs / 1000)} 秒没有数据）`))
    }, idleMs)
    reader.read().then(
      (chunk) => { clearTimeout(timer); resolve(chunk) },
      (error) => { clearTimeout(timer); reject(error) },
    )
  })
}

/** 非流式整段读取也要防空闲挂死：复用同一个看门狗，逐块读再拼。 */
async function readTextWithIdle(response, idleMs = STREAM_IDLE_MS, maxBytes = 4 * 1024 * 1024) {
  if (!response.body) return response.text()
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let text = ""
  let bytes = 0
  for (;;) {
    const { done, value } = await readWithIdle(reader, idleMs)
    if (done) break
    if (value) {
      bytes += value.byteLength ?? 0
      // 错误体/非流式体也要限量：畸形超大响应不能打爆宿主内存（X1 / audit-24 D12）。
      if (bytes > maxBytes) {
        await reader.cancel().catch(() => {})
        throw new DesignError("堆友响应体过大，已中止读取", { code: "BAD_PAYLOAD", status: 502 })
      }
      text += decoder.decode(value, { stream: true })
    }
  }
  return text + decoder.decode()
}

function jsonFromPayload(chunks, model) {
  return new Response(JSON.stringify(aggregateChat(chunks, { model })), {
    status: 200,
    headers: { "content-type": "application/json" },
  })
}

function sseFromPayload(chunks, model) {
  const payload = aggregateChat(chunks, { model })
  // n>1 时每个 choice 都要发出去：aggregateChat 已按 index 分桶，这里只取 [0] 会丢其余分支（audit-111 P3-1）
  const choices = payload.choices.map((choice) => {
    const message = choice.message ?? {}
    const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : []
    return {
      index: choice.index ?? 0,
      delta: {
        role: "assistant",
        content: message.content ?? "",
        ...(message.reasoning_content ? { reasoning_content: message.reasoning_content } : {}),
        ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
      },
      finish_reason: choice.finish_reason ?? (toolCalls.length ? "tool_calls" : "stop"),
    }
  })
  const chunk = {
    ...payload,
    object: "chat.completion.chunk",
    choices,
  }
  const body = `data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
}

export function loaderHook(fetcher = null) {
  return async (getAuth) => {
    const credential = withFetcher(readCredential(await getAuth()), fetcher)
    if (!credential.cookie) {
      // 未登录不能返回空 loader：宿主要拿到显式 401 才会提示重新登录（V3 / audit-24 D6）。
      return {
        baseURL: AGENT_BASE,
        apiKey: "ddesign-cookie",
        fetch: async () => new Response(JSON.stringify({
          error: { type: "authentication_error", code: "sign_in_required", message: "堆友未登录，请先在 magpie 里登录堆友账号" },
        }), { status: 401, headers: { "content-type": "application/json", "x-magpie-sign-in": "expired" } }),
      }
    }
    return {
      baseURL: AGENT_BASE,
      apiKey: "ddesign-cookie",
      fetch: async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
        try {
          if (/\/images\/(generations|edits)\b/.test(url)) return await handleImage(credential, init)
          if (/\/videos\/generations\b/.test(url)) return await handleVideo(credential, init)
          if (!/\/chat\/completions\b/.test(url)) {
            // 透传路径（如 /models）也要带登录态，否则站点按匿名处理
            const passHeaders = new Headers(init?.headers)
            passHeaders.set("cookie", credential.cookie)
            passHeaders.delete("authorization")
            passHeaders.delete("host")
            if (credential.csrf) {
              passHeaders.set("x-csrf-token", credential.csrf)
              passHeaders.set("x-xsrf-token", credential.csrf)
            }
            return fetcherOf(credential)(input, { ...init, headers: passHeaders })
          }
          const headers = new Headers(init?.headers)
          headers.set("cookie", credential.cookie)
          headers.delete("authorization")
          headers.delete("host")
          headers.delete("content-length")
          if (credential.csrf) {
            headers.set("x-csrf-token", credential.csrf)
            headers.set("x-xsrf-token", credential.csrf)
          }
          let requestBody = init?.body
          let parsedBody = null
          let requestedModel = ""
          if (typeof requestBody === "string" || requestBody instanceof Uint8Array) {
            try {
              const text = typeof requestBody === "string" ? requestBody : new TextDecoder().decode(requestBody)
              parsedBody = JSON.parse(text)
              if (parsedBody?.model) {
                requestedModel = String(parsedBody.model)
                if (!modelKnown(requestedModel)) return modelNotFound(requestedModel)
                parsedBody.model = apiIdOf(requestedModel)
              }
              requestBody = JSON.stringify(parsedBody)
            } catch {}
          }
          // OpenAI 契约：缺省 stream 即非流式。解析不出 JSON 体时保持旧默认（流式），不误伤透传体。
          const wantStream = parsedBody ? parsedBody.stream === true : true
          if (wantStream) headers.set("accept", "text/event-stream")
          const response = await fetcherOf(credential)(`${AGENT_BASE}/chat/completions`, {
            method: "POST",
            headers,
            body: requestBody,
            signal: init?.signal,
          })
          if (response.status === 401) {
            await response.body?.cancel?.().catch(() => {})
            return chatErrorResponse(401, "堆友登录已失效，请在 magpie 里重新登录。")
          }
          if (!response.ok) {
            const detail = await readTextWithIdle(response, 15_000).catch(() => "")
            return chatErrorResponse(response.status, `堆友返回 ${response.status}${detail ? `：${String(detail).slice(0, 300)}` : ""}`)
          }
          // 上游的 content-type 恒为 text/event-stream：非流式请求要聚合成 JSON，
          // 流式请求要过滤掉开头的 event:meta 事件，宿主才能解析。
          const ctype = String(response.headers.get("content-type") ?? "")
          if (!wantStream) {
            const text = await readTextWithIdle(response)
            const broken = upstreamErrorFromText(text)
            if (broken) return broken
            const payload = readChatPayload(text)
            if (!payload.length) return errorResponse(new Error("堆友返回了无法解析的内容"), "堆友返回了无法解析的内容")
            // 空回复先判再构造，别白造一个马上丢弃的 Response（audit-149 B9）。
            if (isEmptyReply(payload)) {
              return chatErrorResponse(502, "堆友返回了空回复（模型没有输出内容），可以重试一次")
            }
            return jsonFromPayload(payload, requestedModel || parsedBody?.model)
          }
          if (!/text\/event-stream/i.test(ctype)) {
            const text = await readTextWithIdle(response)
            const broken = upstreamErrorFromText(text)
            if (broken) return broken
            const payload = readChatPayload(text)
            if (!payload.length) return errorResponse(new Error("堆友返回了无法解析的内容"), "堆友返回了无法解析的内容")
            if (isEmptyReply(payload)) {
              return chatErrorResponse(502, "堆友返回了空回复（模型没有输出内容），可以重试一次")
            }
            return sseFromPayload(payload, requestedModel || parsedBody?.model)
          }
          // 流式：先看首块是不是错误帧（上游 5xx/额度不足时常先吐一个 JSON 再断流），
          // 是就换成错误响应，别把错误当正文透传。
          const reader = response.body.getReader()
          // 空回复检测：流式与非流式同口径。peek 到首个内容帧或流结束；全程无内容
          // （空体 / meta-only / 全空 delta）→ 502，别给宿主 200 空流假成功（audit-141 P3-3）。
          const decoder = new TextDecoder()
          const buffered = []
          let acc = ""
          let sawContent = false
          let streamDone = false
          let cur = await readWithIdle(reader)
          for (;;) {
            if (cur.value) { buffered.push(cur.value); acc += decoder.decode(cur.value, { stream: true }) }
            // 错误判据必须先于内容判据：错误帧与内容帧落在同一网络块时，
            // 先判内容会 break 短路掉错误，给宿主 200 假成功（非流式同响应是 4xx）（audit-143 P2-1）。
            const broken = upstreamErrorFromText(acc)
            if (broken) { await reader.cancel().catch(() => {}); return broken }
            const payload = readChatPayload(acc)
            if (payload.length && !isEmptyReply(payload)) { sawContent = true; break }
            // 一直只发 meta/空帧的上游：preview 缓冲无限涨会打爆宿主内存，超过 1MiB 判空回复（audit-24 D21）。
            if (!sawContent && acc.length > 1024 * 1024) {
              await reader.cancel().catch(() => {})
              return chatErrorResponse(502, "堆友只返回了元数据/空帧，没有模型输出，可以重试一次")
            }
            if (cur.done) { streamDone = true; break }
            cur = await readWithIdle(reader)
          }
          if (!sawContent) {
            await reader.cancel().catch(() => {})
            return chatErrorResponse(502, "堆友返回了空回复（模型没有输出内容），可以重试一次")
          }
          // 上游异常：stream:true 却回裸 JSON（无任何 data: 行）。按 SSE 透传宿主会解析出 0 事件，
          // 这里聚合成规范 SSE（与非流式同口径），别给假流（audit-145 P3-8）。
          if (!/(^|\n)[ \t]*data:/i.test(acc)) {
            await reader.cancel().catch(() => {})
            return sseFromPayload(readChatPayload(acc), requestedModel || parsedBody?.model)
          }
          return new Response(filterSseStream(replayStream(buffered, reader, streamDone)), {
            status: 200,
            headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
          })
        } catch (error) {
          // 用户取消：499 cancelled，不报成上游 502（audit-24 D5）。
          if (init?.signal?.aborted || isAbortError(error)) {
            return new Response(JSON.stringify({ error: { type: "cancelled", code: "ABORTED", message: "请求已取消" } }), { status: 499, headers: { "content-type": "application/json" } })
          }
          if (isSignInError(error)) {
            return new Response(JSON.stringify({ error: { type: "authentication_error", code: "sign_in_required", message: String(error.message) } }), { status: 401, headers: { "content-type": "application/json" } })
          }
          return errorResponse(error)
        }
      },
    }
  }
}

export function actionHook(fetcher = null) {
  return async (getAuth, _provider, { id, signal } = {}) => {
    const credential = withFetcher(readCredential(await getAuth()), fetcher)
    if (!credential.cookie) return { message: "未登录堆友，请先登录" }
    if (id === "activity") return { message: "活动页已打开", url: ACTIVITY_URL }
    if (id === "checkin") {
      invalidateUsage(credential)
      try {
        const daily = await claimDailyOnce(credential)
        if (daily.state === "claimed") return { message: `签到成功 +${daily.credit} 堆豆` }
        if (daily.state === "already") return { message: "今天已经签到" }
        if (daily.state === "missing") return { message: "当前没有签到活动" }
        return { message: "签到任务当前不满足领取条件，可能需要先完成站内验证或前置任务" }
      } catch (error) {
        return { message: `签到失败：${String(error?.message ?? error)}` }
      } finally {
        // 动作结束再失效一次：动作进行中并发的 usage 会把旧余额缓存 60s（audit-109 P3-7）
        invalidateUsage(credential)
      }
    }
    if (id === "refresh" || id === "quota") {
      invalidateUsage(credential)
      try {
        const [balance, expiring] = await Promise.all([readBalance(credential, { signal }), readExpiring(credential, { signal }).catch(() => null)])
        const due = expiring?.pointCount ? `，${expiring.pointCount} 个今天到期` : ""
        // 缺值用描述性兜底，不拼「剩余 null/0 堆豆」（V3）
        const amountText = balance.amount != null ? `剩余 ${balance.amount} 堆豆` : "堆豆余额未知（站点未返回）"
        return { message: `${amountText}${due}` }
      } catch (error) {
        return { message: `读余额失败：${String(error?.message ?? error)}` }
      }
    }
    if (id === "spend") {
      invalidateUsage(credential)
      try {
        const [records, balance] = await Promise.all([
          readRecords(credential, { pageSize: 100, signal }),
          readBalance(credential, { signal }).catch(() => null),
        ])
        const spend = spendSummary(records)
        const recent = spend.recent.map((record) => {
          const cost = Number(record?.costPoint)
          const amount = Math.abs(Number(record?.count)) || (Number.isFinite(cost) ? Math.abs(cost) : 0)
          const desc = String(record?.desc ?? record?.model ?? "消耗")
          return `${String(record?.createdAt ?? "").slice(5, 16)} ${desc} -${amount}`
        })
        return {
          message: `今日已花 ${spend.todaySpend} 堆豆，近 ${spend.windowDays} 天 ${spend.windowSpend} 堆豆${balance?.amount != null ? `，剩余 ${balance.amount} 堆豆` : ""}${spend.expired > 0 ? `（另有 ${spend.expired} 堆豆过期扣除，不计入已花）` : ""}；最近扣豆：${spend.lastSpend ? `${spend.lastSpend.desc || "消耗"} -${spend.lastSpend.amount}` : "无"}`,
          recent,
          spending: spend,
        }
      } catch (error) {
        return { message: `读积分明细失败：${String(error?.message ?? error)}` }
      } finally {
        invalidateUsage(credential)
      }
    }
    if (id === "claim-all") {
      invalidateUsage(credential)
      try {
        const daily = await claimDailyOnce(credential)
        const rest = await claimAll(credential, { signal, tasks: daily.tasks })
        const credit = daily.credit + rest.credit
        const names = [...(daily.state === "claimed" ? ["每日登录"] : []), ...rest.granted]
        if (!names.length) return { message: daily.state === "already" ? "今天已经签到，任务也没有可领的" : "暂无可领取的任务" }
        return { message: `已领取：${names.join("、")} +${credit} 堆豆` }
      } catch (error) {
        return { message: `领取失败：${String(error?.message ?? error)}` }
      } finally {
        invalidateUsage(credential)
      }
    }
    return { message: `未知操作：${id || "(空)"}` }
  }
}

export function checkinHook(fetcher = null) {
  return async (getAuth) => {
    const credential = withFetcher(readCredential(await getAuth()), fetcher)
    if (!credential.cookie) return { outcome: "failed", message: "堆友未登录" }
    try {
      const daily = await claimDailyOnce(credential)
      let credit = daily.credit
      const names = []
      if (daily.state === "claimed") names.push("每日登录")
      if (daily.state === "already") {
        // 签到已做，仍把其它任务点一遍（问卷 / Agent 体验等在站内完成后可领）
        const rest = await claimAll(credential, { tasks: daily.tasks })
        credit += rest.credit
        names.push(...rest.granted)
        if (names.length) return { outcome: "claimed", credit, message: `已领取：${names.join("、")} +${credit} 堆豆` }
        return { outcome: "done", message: "今天已签到" }
      }
      if (daily.state === "missing") return { outcome: "inactive", message: "当前没有签到活动" }
      const rest = await claimAll(credential, { tasks: daily.tasks })
      credit += rest.credit
      names.push(...rest.granted)
      if (names.length) return { outcome: "claimed", credit, message: `已领取：${names.join("、")} +${credit} 堆豆` }
      // 签到没真发豆就别报 done：宿主会据此当天不再重试，用户白丢 80 堆豆。
      return { outcome: "ineligible", message: "签到任务当前不满足领取条件，可能需要先完成站内验证或前置任务" }
    } catch (error) {
      if (isSignInError(error)) return { outcome: "failed", message: "堆友登录已失效，请重新登录" }
      return { outcome: "failed", message: String(error?.message ?? error) }
    } finally {
      invalidateUsage(credential)
    }
  }
}
