// 站内 HTTP 客户端：统一 Cookie / XSRF 头、超时、重试与错误码。
//
// 上游的失败有两种：HTTP 状态码（401/403/405/5xx）和 body 里的 success:false + code。
// 站点自己的 code 保留在 error.code 上，调用方按它决定是"登录失效"还是"模型不可用"。

import { WEB_BASE } from "./context.mjs"

// 排查用：只记录「哪个接口、什么状态、凭据形态」，绝不记录凭据内容。
// 写到 stderr，宿主的插件日志会带出来，排查完可以删掉这一段。
function debugLog(entry) {
  try {
    console.error("[ddesign-debug]", JSON.stringify(entry))
  } catch {}
}

export class DesignError extends Error {
  constructor(message, { code, status, payload, retryable = false } = {}) {
    super(message)
    this.name = "DesignError"
    this.code = code ?? null
    this.status = status ?? null
    this.payload = payload ?? null
    this.retryable = retryable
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
    const timer = setTimeout(resolve, ms)
    if (signal) signal.addEventListener("abort", () => { clearTimeout(timer); reject(new DesignError("请求已取消", { code: "ABORTED" })) }, { once: true })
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
  let attempt = 0
  for (;;) {
    attempt += 1
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new DesignError("请求超时", { code: "TIMEOUT", retryable: true })), timeoutMs)
    const onAbort = () => controller.abort(new DesignError("请求已取消", { code: "ABORTED" }))
    signal?.addEventListener("abort", onAbort, { once: true })
    try {
      const response = await fetch(`${origin}${path}`, {
        method: verb,
        headers: headersOf(credential, { json: body !== undefined }),
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      })
      const text = await response.text()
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
          cookieLen: String(credential?.cookie ?? "").length,
          hasCsrf: Boolean(credential?.csrf),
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
        })
      }
      if (!response.ok) {
        throw new DesignError(`堆友接口返回 ${response.status}`, { status: response.status, payload, retryable: isRetryable(response.status) })
      }
      if (payload === null) throw new DesignError("堆友接口返回了非 JSON 内容", { code: "BAD_PAYLOAD", status: response.status })
      return payload.data ?? null
    } catch (error) {
      const retryable = error instanceof DesignError ? error.retryable : true
      if (canRetryVerb && attempt <= retries && retryable) {
        await sleep(300 * attempt, signal)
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
const REQUEST_CODES = new Set(["UNSUPPORTED_MEDIA", "EMPTY_MEDIA", "MISSING_SIZE", "INVALID_REQUEST"])
const RETRYABLE_ACTIONS = new Set(["MISSING_FIRST_FRAME", "UNSUPPORTED_FIRST_FRAME", "UNSUPPORTED_LAST_FRAME", "TOO_MANY_REFERENCES"])
const QUOTA_CODES = new Set(["QUOTA_LIMIT", "INSUFFICIENT_BALANCE", "NO_BALANCE", "POINT_NOT_ENOUGH", "POINT_LIMIT", "BALANCE_NOT_ENOUGH"])
const CREDIT_WORDS = /余额|欠费|充值|额度|堆豆不足|credit|balance|quota/i

/** HTTP 200 信封里的额度类失败，也要当成 429 处理。 */
function creditExhausted(payload, status) {
  if (status === 429 || status === 402) return true
  const code = String(payload?.code ?? "")
  if (QUOTA_CODES.has(code)) return true
  const message = String(payload?.message ?? payload?.detailMessage ?? "")
  return CREDIT_WORDS.test(message)
}

/** 给 agent 的错误体：状态码按错误性质分层，body 保持 OpenAI 形状。 */
export function errorResponse(error, fallbackMessage = "堆友接口暂时不可用") {
  const design = error instanceof DesignError ? error : null
  const code = String(design?.code ?? "upstream_error")
  const message = String(design?.message ?? error?.message ?? fallbackMessage)
  let status = 502
  const raw = Number(design?.status)
  // 上游 5xx 统一按网关故障 502 报；4xx 保留厂商状态码（429/400/403/404 都有明确语义）
  if (raw === 429 || (raw >= 400 && raw < 500)) status = raw
  let type = "upstream_error"
  if (code === "SIGN_IN_REQUIRED" || code === "NO_COOKIE") {
    status = 401
    type = "authentication_error"
  } else if (REQUEST_CODES.has(code) || RETRYABLE_ACTIONS.has(code)) {
    status = 400
    type = "invalid_request_error"
  } else if (code === "NO_PUBLIC_ID" || code === "TASK_EMPTY") {
    status = 502
    type = "upstream_error"
  } else if (code === "TASK_TIMEOUT" || code === "TASK_FAILED") {
    // 任务已经提交（堆豆已经扣了），绝不能给个让宿主重试的状态码
    status = 504
    type = "upstream_error"
  } else if (code === "ABORTED") {
    status = 499
    type = "cancelled"
  } else if (code === "TIMEOUT" || code === "NETWORK") {
    status = 503
    type = "upstream_unavailable"
  } else if (MODEL_CODES.has(code)) {
    status = 404
    type = "model_not_found"
  }
  // 额度类错误必须同时命中 creditWords + brokeWords，网关才不会按 failRate 指数重试
  const body = { error: { type, code, message } }
  if (status === 429) {
    body.error.message = `堆友额度不足：${message}（余额不足，请充值或明天再试）`
    body.error.credit = "exhausted"
  }
  const headers = { "content-type": "application/json" }
  if (status === 429) headers["retry-after"] = "60"
  // 网络/超时不是账号问题，标 kept 免得宿主把账号摘掉
  if (status === 503) headers["x-magpie-sign-in"] = "kept"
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
