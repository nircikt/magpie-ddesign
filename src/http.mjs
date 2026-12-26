// 站内 HTTP 客户端：统一 Cookie / XSRF 头、超时、重试与错误码。
//
// 上游的失败有两种：HTTP 状态码（401/403/405/5xx）和 body 里的 success:false + code。
// 站点自己的 code 保留在 error.code 上，调用方按它决定是"登录失效"还是"模型不可用"。

import { WEB_BASE } from "./context.mjs"
import { fetcherOf } from "./fetch-impl.mjs"

/** 响应体上限：站点 JSON 正常只有几 KB；无上限读取会被畸形/超大响应打爆宿主内存。 */
export const RESPONSE_MAX_BYTES = 4 * 1024 * 1024

/** 整段读取响应体也要防空闲挂死：首字节后上游不动时按超时报错，不永久等；并限制总体积。 */
export async function readResponseText(response, idleMs = 30_000, maxBytes = RESPONSE_MAX_BYTES) {
  if (!response.body) return response.text()
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let text = ""
  let bytes = 0
  for (;;) {
    const read = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { reader.cancel().catch(() => {}); reject(new DesignError("响应体读取超时", { code: "TIMEOUT", retryable: true })) }, idleMs)
      reader.read().then(
        (chunk) => { clearTimeout(timer); resolve(chunk) },
        (error) => { clearTimeout(timer); reject(error) },
      )
    })
    if (read.done) break
    if (read.value) {
      bytes += read.value.byteLength ?? 0
      if (bytes > maxBytes) {
        await reader.cancel().catch(() => {})
        throw new DesignError(`响应体超过 ${Math.round(maxBytes / 1024 / 1024)}MB 上限`, { code: "BAD_PAYLOAD", status: 502 })
      }
      text += decoder.decode(read.value, { stream: true })
    }
  }
  return text + decoder.decode()
}

/** Retry-After：秒数或 HTTP 日期都认；解析不出返回 null。 */
export function retryAfterMsOf(response) {
  const raw = String(response?.headers?.get?.("retry-after") ?? "").trim()
  if (!raw) return null
  const seconds = Number(raw)
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000)
  const at = Date.parse(raw)
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : null
}

/** 用户取消：宿主/上游把 abort 包成 DOMException 或普通 Error 都要认出来（不能报成上游故障）。 */
export function isAbortError(error) {
  if (!error) return false
  if (error instanceof DesignError) return error.code === "ABORTED"
  const name = String(error.name ?? "")
  return name === "AbortError" || String(error.code ?? "") === "ABORT_ERR"
}

// 排查用：只记录「哪个接口、什么状态、凭据形态」，绝不记录凭据内容。
// 默认静默，DDESIGN_DEBUG=1 时写到 stderr，宿主的插件日志会带出来。
function debugLog(entry) {
  // 默认静默：每个失败请求都往宿主日志写一行会刷屏；排查时设 DDESIGN_DEBUG=1 打开。
  // 只认 "1"：设 "0"/"false" 想关却因非空字符串 truthy 反而打开（audit-111 P3-5）
  if (process.env.DDESIGN_DEBUG !== "1") return
  try {
    console.error("[ddesign-debug]", JSON.stringify(entry))
  } catch {}
}

export class DesignError extends Error {
  constructor(message, { code, status, payload, retryable = false, retryAfterMs = null } = {}) {
    super(message)
    this.name = "DesignError"
    this.code = code ?? null
    this.status = status ?? null
    this.payload = payload ?? null
    this.retryable = retryable
    this.retryAfterMs = retryAfterMs
  }
}

export function headersOf(credential, { json = false } = {}) {
  const headers = { accept: "application/json, text/plain, */*", cookie: String(credential?.cookie ?? "") }
  if (credential?.csrf) {
    headers["x-csrf-token"] = String(credential.csrf)
    headers["x-xsrf-token"] = String(credential.csrf)
  }
  if (json) headers["content-type"] = "application/json"
  return headers
}

function isRetryable(status) {
  return status === 408 || status === 425 || status === 429 || status >= 500
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    // signal 已经 aborted 时监听器永不触发：不前置检查就会照常睡完再重发（audit-109 P2-1）
    if (signal?.aborted) {
      reject(new DesignError("请求已取消", { code: "ABORTED" }))
      return
    }
    const onAbort = () => { clearTimeout(timer); reject(new DesignError("请求已取消", { code: "ABORTED" })) }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    if (signal) signal.addEventListener("abort", onAbort, { once: true })
  })
}

/**
 * 请求站内 API。默认 GET；body 存在时 POST。
 * 返回解析后的 data（成功响应里 payload.data），并把 success:false 转成 DesignError。
 */
export async function request(credential, path, { method, body, signal, timeoutMs = 30_000, retries = 1, origin = WEB_BASE } = {}) {
  if (!credential?.cookie) throw new DesignError("堆友登录态缺失", { code: "NO_COOKIE" })
  if (signal?.aborted) throw new DesignError("请求已取消", { code: "ABORTED" })
  const verb = method ?? (body === undefined ? "GET" : "POST")
  // 只有幂等的读接口才值得重发：POST 重试会重复建单/重复扣豆。
  const canRetryVerb = verb === "GET" || verb === "HEAD"
  // 会话可能在请求前就旧了：遇到 401 时用它换一份新会话再重试一次（401 说明这次没被执行，POST 也安全）。
  let active = credential
  let healed = false
  let attempt = 0
  for (;;) {
    attempt += 1
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new DesignError("请求超时", { code: "TIMEOUT", retryable: true })), timeoutMs)
    const onAbort = () => controller.abort(new DesignError("请求已取消", { code: "ABORTED" }))
    signal?.addEventListener("abort", onAbort, { once: true })
    try {
      const response = await fetcherOf(active)(`${origin}${path}`, {
        method: verb,
        headers: headersOf(active, { json: body !== undefined }),
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      })
      const text = await readResponseText(response)
      let payload = null
      try {
        payload = text ? JSON.parse(text) : null
      } catch {
        payload = null
      }
      if (!response.ok || payload?.success === false) {
        debugLog({
          path,
          verb,
          status: response.status,
          code: payload?.code ?? null,
          message: String(payload?.message ?? "").slice(0, 80),
          cookieLen: String(active?.cookie ?? "").length,
          hasCsrf: Boolean(active?.csrf),
          bodyKeys: body && typeof body === "object" ? Object.keys(body) : [],
        })
      }
      if (response.status === 401 || payload?.code === "401" || payload?.code === 401) {
        throw new DesignError("堆友登录已失效，请重新登录", { code: "SIGN_IN_REQUIRED", status: response.status, payload })
      }
      if (payload?.success === false) {
        // 站点常把「额度用完」放在 HTTP 200 的信封里；不翻成 429 的话网关会当成普通故障指数重试。
        const exhausted = creditExhausted(payload, response.status)
        throw new DesignError(payload.detailMessage || payload.message || "堆友接口返回失败", {
          code: exhausted ? "QUOTA_LIMIT" : payload.code ?? null,
          status: exhausted ? 429 : response.status,
          payload,
          retryable: exhausted ? false : isRetryable(response.status),
          retryAfterMs: retryAfterMsOf(response),
        })
      }
      if (!response.ok) {
        throw new DesignError(`堆友接口返回 ${response.status}`, { status: response.status, payload, retryable: isRetryable(response.status), retryAfterMs: retryAfterMsOf(response) })
      }
      if (payload === null) throw new DesignError("堆友接口返回了非 JSON 内容", { code: "BAD_PAYLOAD", status: response.status })
      return payload.data ?? null
    } catch (error) {
      // 用户已取消：无论上游/注入 fetch 把 abort 包成什么错误，都按 ABORTED(499) 报，
      // 不能包成 NETWORK(503/retryable) 让宿主重试一个已取消的请求（audit-109 P2-1/P2-2）
      if (signal?.aborted) throw new DesignError("请求已取消", { code: "ABORTED" })
      // 401 自愈：凭据上挂了 healer（见 session.mjs）且还换得动，就换一份会话重试这一次。
      if (!healed && !isAbortError(error) && isSignInError(error) && typeof active?.healer === "function") {
        healed = true
        const next = await active.healer(active, { signal }).catch(() => null)
        if (next?.cookie && next.cookie !== active.cookie) {
          active = next
          continue
        }
      }
      const retryable = error instanceof DesignError ? error.retryable : true
      if (canRetryVerb && attempt <= retries && retryable) {
        // 尊重上游 Retry-After；但超过 5s 就不在插件里干等（会卡住卡片/登录），把退避交回宿主。
        const hinted = error instanceof DesignError ? error.retryAfterMs : null
        // D8：429 没有 Retry-After 头时用 1s 起指数退避（1s、2s…），其余错误保持 300ms 起；有头一律按头（上限 5s）。
        const rateLimited = Number(error?.status ?? 0) === 429
        const wait = Number.isFinite(hinted) && hinted > 0 ? hinted : (rateLimited ? 1000 : 300) * attempt
        if (wait > 5000) throw error
        await sleep(wait, signal)
        continue
      }
      throw error instanceof DesignError
        ? error
        : new DesignError(String(error?.message ?? error), { code: "NETWORK", retryable: true })
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
    }
  }
}

// 站点自己的业务码分三类：
//   - 模型级（模型不存在 / 没有权限 / 已下线）：只搁置这一个模型，别把整账号标记失败
//   - 请求级（参数不对、素材类型不支持）：400，agent 能自己改参数重试
//   - 其它：上游故障，502/503
const MODEL_CODES = new Set(["CE-001", "CE-002", "CE-011", "PL-004", "MODEL_NOT_FOUND", "NO_PERMISSION", "MODEL_OFFLINE"])
const REQUEST_CODES = new Set(["UNSUPPORTED_MEDIA", "UNSUPPORTED_PARAM", "EMPTY_MEDIA", "MISSING_SIZE", "INVALID_REQUEST", "PROMPT_TOO_LONG", "MISSING_REFERENCE"])
const RETRYABLE_ACTIONS = new Set(["MISSING_FIRST_FRAME", "UNSUPPORTED_FIRST_FRAME", "UNSUPPORTED_LAST_FRAME", "TOO_MANY_REFERENCES"])
const QUOTA_CODES = new Set(["QUOTA_LIMIT", "INSUFFICIENT_BALANCE", "NO_BALANCE", "POINT_NOT_ENOUGH", "POINT_LIMIT", "BALANCE_NOT_ENOUGH", "POINT_INSUFFICIENT_BALANCE"])
export const CREDIT_WORDS = /余额|欠费|充值|额度|堆豆不足|credit|balance|quota/i
// 通道级限流（TPM/RPM/token 配额）：文案里常带 quota/额度，但账号余额没耗尽。
// 命中这些信号时绝不打 credit=exhausted，否则健康账号会被宿主判成欠费（BUG #535 同型）。
export const RATE_LIMIT_SIGNALS = /rate[_ -]?limit|too many requests|quota exceeded|allocated quota|token[_ -]?limit|\btpm\b|\brpm\b|throttl|限流|并发|频繁|总额度已消耗完|场景总额度/i
// 上游 ideaLAB 的场景级额度耗尽（实测 `businessCode: Nano banana pro该场景总额度已消耗完`）：
// 与堆豆钱包余额无关，也不是参数错误；按通道级限流回 429 + retry-after，别让宿主锁 10 分钟。
export const SCENE_QUOTA_SIGNALS = /总额度已消耗完|场景总额度/i

export function isSceneQuotaExhausted(message) {
  return SCENE_QUOTA_SIGNALS.test(String(message ?? ""))
}

export function sceneQuotaMessage(message) {
  const scene = /Nano banana pro/i.test(String(message ?? "")) ? "（Nano banana pro / ideaLAB）" : ""
  return `堆友上游场景通道资源耗尽${scene}；这是上游通道侧限制，可稍后重试或联系 ideaLAB 平台`
}

// ── 渠道经济档（2026-12-25 上游改版实测）───────────────────────────────
// d.design 的 Agent 渠道（网页 Cookie 会话，channelCode=DDESIGN/DDESIGN_PRO）现在由服务端选模：
//   HTTP 200 + `event:error`
//   {"success":false,"errorCode":"CHAT_MODEL_NOT_ALLOWED",
//    "message":"此接口由服务端选模，请移除 model 和 modelId 参数"}
// 站内 agent SDK 的 usesChannelEconomyChat() 对同一渠道也会 delete body.model/modelId
// （只有 auth.type 为 bearer/apiKey 的调用方才允许客户端选模）。
// 这是渠道策略，不是登录/额度/模型故障：插件必须剥掉 model 重发，不能当 502 上抛。
export const CHANNEL_ECONOMY_CODES = new Set(["CHAT_MODEL_NOT_ALLOWED"])
export const CHANNEL_ECONOMY_SIGNALS = /CHAT_MODEL_NOT_ALLOWED|服务端选模|由服务端选择经济档/i

export function isChannelEconomyRejection(text, code = "") {
  const raw = String(code ?? "").trim()
  if (raw && CHANNEL_ECONOMY_CODES.has(raw)) return true
  return CHANNEL_ECONOMY_SIGNALS.test(String(text ?? ""))
}

// 经济档的单次请求预算错误（2026-12-25 实测文案）：
//   「max_completion_tokens 超过允许范围」/「输入与输出 token 总上限超过限制」/「消息内容超过 token 上限」
// 这些是请求级参数问题（输入或输出预算超了），不是上游故障：必须报 400 让宿主压缩/改参数，
// 报 502 会让宿主按 5xx 冷却 10 分钟 —— 这正是「插件测试成功、路由里一直限速」的直接原因。
export const CONTEXT_LIMIT_SIGNALS = /max_completion_tokens 超过允许范围|输入与输出 token 总上限超过限制|消息内容超过 token 上限|context length exceeded|maximum context|token limit exceeded/i

export function isContextLimitRejection(text) {
  return CONTEXT_LIMIT_SIGNALS.test(String(text ?? ""))
}

export function contextLimitMessage() {
  return "堆友这条渠道单次请求总预算约 64K token（输入+输出合计）；本次超出，插件已自动压低输出预算，仍超请压缩对话后重试"
}

/** 上游正文里常见的 `businessCode: CE-001` / `businessCode: rate_limit_exceeded`。 */
export function businessCodeOf(message) {
  const match = /(?:^|[\s,;])businessCode:\s*([A-Za-z0-9_-]+)/i.exec(String(message ?? ""))
  return match ? match[1] : ""
}

/** 只有这些码才代表「额度真的没了」；普通数字 429 是限流，不是欠费。 */
export function isQuotaCode(value) {
  return QUOTA_CODES.has(String(value ?? "").trim())
}

/**
 * 把站点的字符串业务码或数字状态码翻成 HTTP 语义。
 * chat 的 200 信封与媒体/堆豆的 DesignError 共用这一张表，避免同一个 CE-011
 * 在一条路径报 404、另一条路径报 502。
 */
export function statusOfCode(value) {
  const code = String(value ?? "").trim()
  if (!code) return 0
  if (MODEL_CODES.has(code)) return 404
  if (QUOTA_CODES.has(code)) return 429
  // 渠道经济档不是模型名错/权限错：归请求级 400，语义是「这条渠道不接受客户端选模」。
  if (CHANNEL_ECONOMY_CODES.has(code)) return 400
  if (REQUEST_CODES.has(code) || RETRYABLE_ACTIONS.has(code)) return 400
  if (code === "SIGN_IN_REQUIRED" || code === "NO_COOKIE" || code === "401") return 401
  if (code === "ABORTED") return 499
  if (code === "TIMEOUT" || code === "NETWORK") return 503
  if (/^\d{3}$/.test(code)) {
    const numeric = Number(code)
    if (numeric >= 400 && numeric < 600) return numeric
  }
  return 0
}

/**
 * 统一的上游错误分类：chat 的 200 信封与媒体/堆豆的 DesignError 共用。
 * `credit` 是结构化结论，调用方不再靠文案二次猜；显示文案另行中性化。
 */
export function classifyUpstreamFailure({ code = "", message = "", status = 0 } = {}) {
  const rawCode = String(code ?? "").trim()
  const text = String(message ?? "")
  const business = businessCodeOf(text)
  const effectiveCode = rawCode && rawCode !== "0" ? rawCode : business
  const byCode = statusOfCode(effectiveCode)
  const numeric = Number(effectiveCode)
  const explicit = Number(status)

  if (isSceneQuotaExhausted(text)) {
    return { kind: "scene_quota", status: 429, credit: false, message: sceneQuotaMessage(text) }
  }
  // 渠道经济档：插件已剥 model 重发；若仍到这里（例如重发也失败），给请求级 400 + 中性文案，
  // 不让宿主把它当上游故障退避，也不打 credit。
  if (isChannelEconomyRejection(text, effectiveCode)) {
    return { kind: "channel_economy", status: 400, credit: false, message: channelEconomyMessage() }
  }
  // 单次请求预算超限（输入+输出 > 64K / output 超上限）：请求级 400，别让宿主按 5xx 冷却。
  if (isContextLimitRejection(text)) {
    return { kind: "request", status: 400, credit: false, message: contextLimitMessage() }
  }
  // 站点钱包余额为 0：网页 Cookie 渠道的 chat 从 2026-12-24 23:24 起按 token 扣堆豆，
  // 余额为 0 时上游回 `event:error {"type":"error","errorCode":"POINT_INSUFFICIENT_BALANCE","content":"堆豆不足，请充值后再试"}`。
  // 这是账号级欠费，不是通道故障：归 402 + credit —— 不按 5xx 冷却 10 分钟，也不按 429 锁 30 分钟，
  // 充值或次日签到领到堆豆后立刻可用。文案由 chatErrorResponse 补「（余额不足，请充值或明天再试）」。
  if (effectiveCode === "POINT_INSUFFICIENT_BALANCE") {
    return { kind: "quota", status: 402, credit: true, message: "堆豆不足" }
  }
  if (effectiveCode === "SIGN_IN_REQUIRED" || effectiveCode === "NO_COOKIE" || byCode === 401 || explicit === 401) {
    return { kind: "auth", status: 401, credit: false, message: text }
  }
  if (MODEL_CODES.has(effectiveCode) || byCode === 404 || explicit === 404) {
    return { kind: "model", status: 404, credit: false, message: text }
  }
  if (QUOTA_CODES.has(effectiveCode) || byCode === 402 || explicit === 402) {
    return { kind: "quota", status: byCode === 402 || explicit === 402 ? 402 : 429, credit: true, message: text }
  }
  if (CREDIT_WORDS.test(text) && !RATE_LIMIT_SIGNALS.test(text)) {
    return { kind: "quota", status: 429, credit: true, message: text }
  }
  if (RATE_LIMIT_SIGNALS.test(text) || byCode === 429 || explicit === 429) {
    return { kind: "rate_limit", status: 429, credit: false, message: text }
  }
  if (effectiveCode === "PERMISSION_DENIED" || explicit === 403) {
    return { kind: "permission", status: 403, credit: false, message: text }
  }
  if (REQUEST_CODES.has(effectiveCode) || RETRYABLE_ACTIONS.has(effectiveCode) || byCode === 400 || explicit === 400) {
    return { kind: "request", status: 400, credit: false, message: text }
  }
  return { kind: "upstream", status: 502, credit: null, message: text }
}

/** 渠道经济档的对外文案：中性、不含余额/额度词，避免宿主按错误体文案误判限流或欠费。 */
export function channelEconomyMessage() {
  return "堆友这条渠道由服务端选模（经济档），不接受客户端指定模型；插件已改为服务端选模重试"
}

/** HTTP 200 信封里的额度类失败，也要当成 429 处理。
 *  注意：裸 429 本身不算额度耗尽——普通限流也是 429，必须看码/文案，
 *  否则会把「请求过于频繁」误报成「余额不足」。402 才是天然的欠费语义。 */
function creditExhausted(payload, status) {
  if (status === 402) return true
  const code = String(payload?.code ?? "")
  if (QUOTA_CODES.has(code)) return true
  const message = String(payload?.message ?? payload?.detailMessage ?? "")
  return CREDIT_WORDS.test(message) && !RATE_LIMIT_SIGNALS.test(message)
}

/** 给 agent 的错误体：状态码按错误性质分层，body 保持 OpenAI 形状。 */
export function errorResponse(error, fallbackMessage = "堆友接口暂时不可用") {
  // 用户取消不是上游故障：499 cancelled，别让宿主把它当失败重试（audit-24 D5）。
  if (isAbortError(error)) {
    return new Response(JSON.stringify({ error: { type: "cancelled", code: "ABORTED", message: "请求已取消" } }), {
      status: 499, headers: { "content-type": "application/json" },
    })
  }
  const design = error instanceof DesignError ? error : null
  const code = String(design?.code ?? "upstream_error")
  const message = String(design?.message ?? error?.message ?? fallbackMessage)
  let status = 502
  const raw = Number(design?.status)
  // 上游显式 403/429/5xx 自带语义（权限/限流/站点故障），优先于模型码的 404 映射，
  // 免得丢 retry-after（429）或 kept（5xx）；与十三轮 raw403 守卫同理（audit-129 P3-2）。
  const vendorPriority = raw === 403 || raw === 429 || (raw >= 500 && raw < 600)
  // 上游 5xx 统一按网关故障 502 报；4xx 保留厂商状态码（429/400/403/404 都有明确语义）
  if (raw === 429 || (raw >= 400 && raw < 500)) status = raw
  let type = "upstream_error"
  // 厂商状态码自带语义：与 chat 路径同形状（403 权限 / 404 模型 / 401 登录 / 429 限流）
  if (raw === 401) type = "authentication_error"
  else if (raw === 403) type = "permission_error"
  else if (raw === 404) type = "model_not_found"
  else if (raw === 429) type = "rate_limit_error"
  else if (raw === 402) type = "insufficient_quota"
  // 其余显式 4xx（400/405/409…，除 402 欠费）是确定性客户端错误，归 invalid_request_error，
  // 不让 agent 当上游故障反复重试（如外部参考图永久坏链 400，audit-147 P3-4）。
  else if (raw >= 400 && raw < 500 && raw !== 402) type = "invalid_request_error"
  if (code === "SIGN_IN_REQUIRED" || code === "NO_COOKIE") {
    status = 401
    type = "authentication_error"
  } else if (REQUEST_CODES.has(code) || RETRYABLE_ACTIONS.has(code)) {
    status = 400
    type = "invalid_request_error"
  } else if (code === "NO_PUBLIC_ID") {
    status = 502
    type = "upstream_error"
  } else if (code === "TASK_TIMEOUT" || code === "TASK_FAILED" || code === "TASK_EMPTY" || code === "SUBMIT_TIMEOUT" || code === "TASK_PENDING") {
    // 任务已经提交（堆豆已经扣了）/建单超时可能已提交，绝不能给个让宿主重试的状态码
    status = 504
    type = "upstream_error"
  } else if (code === "ABORTED") {
    status = 499
    type = "cancelled"
  } else if (code === "TIMEOUT" || code === "NETWORK") {
    status = 503
    type = "upstream_unavailable"
  } else if (MODEL_CODES.has(code) && !vendorPriority) {
    status = 404
    type = "model_not_found"
  } else if (!vendorPriority) {
    // 字符串码 "400"/"403"/"429" 与数字码走同一张表；否则同一错误在不同路径语义不一致。
    // 上游显式 403（权限/VIP）优先于模型码的 404 映射：NO_PERMISSION+403 应报 permission_error
    // 而非 model_not_found，免得 agent 误判成模型名打错（audit-127 P3-1）。raw 缺省时仍按码表归 404。
    const byCode = statusOfCode(code)
    if (byCode === 429) {
      status = 429
      type = "rate_limit_error"
    } else if (byCode === 403) {
      status = 403
      type = "permission_error"
    } else if (byCode >= 400 && byCode < 500) {
      status = byCode
      type = "invalid_request_error"
    }
  }
  // 只有真的额度耗尽才改写文案并打 credit 标记；普通限流保留站点原文案。
  if (status === 429 && type === "upstream_error") type = "rate_limit_error"
  const sceneQuota = isSceneQuotaExhausted(message)
  if (sceneQuota) {
    status = 429
    type = "rate_limit_error"
  }
  // 402 是天然欠费语义（creditExhausted 也认 402），必须与 429 额度耗尽同样打 credit 标记，
  // 否则宿主收不到 credit=exhausted、账号额度卡片不更新（audit-141 P3-7）。
  const quota = !sceneQuota && (status === 402 || (status === 429 && (QUOTA_CODES.has(code) || (CREDIT_WORDS.test(message) && !RATE_LIMIT_SIGNALS.test(message)) || creditExhausted(design?.payload, 0))))
  const body = { error: { type, code, message: sceneQuota ? sceneQuotaMessage(message) : message } }
  // 上传/建单失败时站点可能已留孤儿素材（无删除端点）：把 orphanFileId(s) 暴露给宿主，
  // 否则清理信息只挂在 payload 里被整体丢弃，永远到不了日志/agent（audit-147 P3-1）。
  const payload = design?.payload
  const orphans = Array.isArray(payload?.orphanFileIds) && payload.orphanFileIds.length
    ? payload.orphanFileIds
    : payload?.orphanFileId ? [payload.orphanFileId] : null
  if (orphans) body.error.orphan_file_ids = orphans
  // 任务已提交后失败：把 publicId 透给宿主/agent，便于去站点核对产物，而不是只看到一个故障码。
  if (payload?.publicId) body.error.task_id = String(payload.publicId)
  if (quota) {
    body.error.message = `堆友额度不足：${message}（余额不足，请充值或明天再试）`
    body.error.credit = "exhausted"
  }
  const headers = { "content-type": "application/json" }
  // O9: every 429 carries retry-after (quota-exhausted hosts stop via credit=exhausted, not via a missing header).
  if (status === 429) headers["retry-after"] = "60"
  // 网络/超时不是账号问题，标 kept 免得宿主把账号摘掉
  if (status === 503) headers["x-magpie-sign-in"] = "kept"
  // 403 是模型级权限（VIP/风控），5xx 是站点故障：都不是登录失效，与 chat 路径同语义。
  if (status === 403 || status >= 500) headers["x-magpie-sign-in"] = "kept"
  return new Response(JSON.stringify(body), { status, headers })
}

/** 登录失效不需要给 agent 看细节，用量卡片直接标 expired。 */
export function isSignInError(error) {
  return error instanceof DesignError && (error.code === "SIGN_IN_REQUIRED" || error.code === "NO_COOKIE")
}

/** 模型级错误不算账号问题：用量卡片保持登录态。 */
export function isModelLevelError(error) {
  return error instanceof DesignError && MODEL_CODES.has(String(error.code ?? ""))
}

/**
 * chat 路径的错误响应：与 errorResponse 共用同一套语义（单一错误 IR，audit-24 D23）。
 * credit:false 给「通道级 token 限流」用：文案带 quota 但余额没耗尽，打了会让宿主误判欠费。
 */
export function chatErrorResponse(status, message, { quota = false, credit = null } = {}) {
  const code = status === 401 ? "sign_in_required"
    : status === 403 ? "model_forbidden"
      : status === 404 ? "model_not_found"
        : status === 400 ? "invalid_request"
          : status === 429 ? "rate_limited"
            : status === 402 ? "insufficient_quota"
              : "upstream_error"
  const type = status === 401 ? "authentication_error"
    : status === 403 ? "permission_error"
      : status === 404 ? "model_not_found"
        : status === 400 ? "invalid_request_error"
          : status === 429 ? "rate_limit_error"
            : status === 402 ? "insufficient_quota"
              : "upstream_error"
  const quotaHit = credit === false
    ? status === 402
    : status === 402 || (status === 429 && (quota || (CREDIT_WORDS.test(message) && !RATE_LIMIT_SIGNALS.test(message))))
  const sceneQuota = !quotaHit && isSceneQuotaExhausted(message)
  const text = quotaHit
    ? `${message}（余额不足，请充值或明天再试）`
    : sceneQuota
      // 宿主会对 429 文案做余额/额度关键词分类；给宿主的消息不能含「余额/额度/quota」等词，
      // 否则即使不打 credit=exhausted 也会被标成「429 余额不足」并锁 30 分钟。
      ? sceneQuotaMessage(message)
      : message
  const headers = { "content-type": "application/json" }
  if (status === 403) headers["x-magpie-sign-in"] = "kept"
  if (status === 429) headers["retry-after"] = "60"
  if (status >= 500) headers["x-magpie-sign-in"] = "kept"
  const error = { type, code, message: text }
  if (quotaHit) error.credit = "exhausted"
  return new Response(JSON.stringify({ error }), { status, headers })
}
