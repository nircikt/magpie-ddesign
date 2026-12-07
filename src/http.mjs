// 站内 HTTP 客户端：统一 Cookie / XSRF 头、超时、重试与错误码。
//
// 上游的失败有两种：HTTP 状态码（401/403/405/5xx）和 body 里的 success:false + code。
// 站点自己的 code 保留在 error.code 上，调用方按它决定是"登录失效"还是"模型不可用"。

import { WEB_BASE } from "./context.mjs"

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
  const verb = method ?? (body === undefined ? "GET" : "POST")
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
      if (response.status === 401 || payload?.code === "401" || payload?.code === 401) {
        throw new DesignError("堆友登录已失效，请重新登录", { code: "SIGN_IN_REQUIRED", status: response.status, payload })
      }
      if (payload?.success === false) {
        throw new DesignError(payload.detailMessage || payload.message || "堆友接口返回失败", {
          code: payload.code ?? null,
          status: response.status,
          payload,
          retryable: isRetryable(response.status),
        })
      }
      if (!response.ok) {
        throw new DesignError(`堆友接口返回 ${response.status}`, { status: response.status, payload, retryable: isRetryable(response.status) })
      }
      if (payload === null) throw new DesignError("堆友接口返回了非 JSON 内容", { code: "BAD_PAYLOAD", status: response.status })
      return payload.data ?? null
    } catch (error) {
      const retryable = error instanceof DesignError ? error.retryable : true
      if (attempt <= retries && retryable) {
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

/** 给 agent 的错误体：认证类错误用 401，其余 502，body 保持 OpenAI 形状。 */
export function errorResponse(error, fallbackMessage = "堆友接口暂时不可用") {
  const design = error instanceof DesignError ? error : null
  const status = design?.code === "SIGN_IN_REQUIRED" || design?.code === "NO_COOKIE" ? 401 : 502
  const code = design?.code ?? "upstream_error"
  return new Response(JSON.stringify({
    error: {
      type: status === 401 ? "authentication_error" : "upstream_error",
      code,
      message: String(design?.message ?? error?.message ?? fallbackMessage),
    },
  }), { status, headers: { "content-type": "application/json" } })
}

/** 登录失效不需要给 agent 看细节，用量卡片直接标 expired。 */
export function isSignInError(error) {
  return error instanceof DesignError && (error.code === "SIGN_IN_REQUIRED" || error.code === "NO_COOKIE")
}
