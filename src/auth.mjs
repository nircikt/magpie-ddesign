// auth 钩子：登录、用量、请求转发、卡片按钮、每日签到。
//
// 这里的每个动作都是"账号持有人自己在网站上做的那一步"：
// 读余额 / 读任务 / 点签到 / 领取已经达成的任务奖励。
// 问卷、认证、体验类任务只领取站点已经判定完成的奖励，不代做内容。

//
// 拆分后本文件只保留：登录（浏览器 / 粘贴 Cookie）与 chat 转发；
// 用量/动作/签到在 usage.mjs，图片/视频请求处理在 media-handlers.mjs（下方原样重导出，导入面不变）。

import { createHash } from "node:crypto"
import { AGENT_BASE, WEB_BASE, ECONOMY_OUTPUT_TOKENS } from "./context.mjs"
import { accountIdOf, csrfOf } from "./credential.mjs"
import { DesignError, errorResponse, isSignInError, isQuotaCode, statusOfCode, RATE_LIMIT_SIGNALS, classifyUpstreamFailure, chatErrorResponse, isAbortError, isChannelEconomyRejection, channelEconomyMessage, isContextLimitRejection } from "./http.mjs"
import { browserLogin } from "./browser-login.mjs"
import { readBalance, readUser } from "./points.mjs"
import { apiIdOf } from "./models.mjs"
import { aggregateChat, filterSseStream, readChatPayload } from "./sse.mjs"
import { fetcherOf, withFetcher } from "./fetch-impl.mjs"
import { refreshSession, runtimeCredential } from "./session.mjs"
import { handleImage, handleVideo, modelKnown, modelNotFound } from "./media-handlers.mjs"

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
  // 形态一 { error: {…} }；形态二 { success:false, code, message }；形态三 { type:"error", errorCode, content }
  const inner = (node.error && typeof node.error === "object" && !Array.isArray(node.error))
    ? node.error
    : node.success === false ? node
      : (String(node.type ?? "").trim().toLowerCase() === "error" || node.errorCode != null) ? node
        : null
  if (!inner) return null
  const message = inner.message ?? inner.msg ?? inner.detailMessage ?? inner.error_message ?? inner.content ?? node.message ?? node.msg ?? node.content
  const code = inner.code ?? node.code ?? node.errorCode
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
    // 上游错误帧把业务码放在 errorCode（如 CHAT_MODEL_NOT_ALLOWED），老信封用 code/status。
    const rawCode = json.errorCode ?? json.code ?? json.status ?? 0
    const byCode = statusOfCode(rawCode)
    const numeric = Number(rawCode)
    // 站点自己的 SSE 错误帧是 `{type:"error", errorCode, content}`：既没有 error 对象、也没有
    // success 字段，正文放在 content。只认 error/success 会把「堆豆不足」这类真错误漏成空回复
    // （1.2.8 实测：余额 0 时 provider test 与路由全报「502 空回复」，把欠费说成模型没输出）。
    const errorFrame = String(json.type ?? "").trim().toLowerCase() === "error"
    const rawMessage = json.message ?? json.msg ?? json.error?.message
      ?? (typeof json.error === "string" ? json.error : null)
      ?? (typeof json.content === "string" ? json.content : null)
    const message = rawMessage ?? "堆友返回了错误"
    const bad = Boolean(json.error) || json.success === false || errorFrame || byCode >= 400 || (numeric >= 400 && numeric < 600)
    if (!bad) return null
    const classified = classifyUpstreamFailure({
      code: rawCode,
      message,
      status: byCode >= 400 ? byCode : numeric >= 400 && numeric < 600 ? numeric : 0,
    })
    // 分类结果是结构化的（kind/status/credit）；显示文案在 chatErrorResponse 里做中性化。
    return chatErrorResponse(classified.status, classified.message, {
      quota: classified.kind === "quota" || isQuotaCode(rawCode),
      credit: classified.credit,
    })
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

// ── 渠道经济档（服务端选模）──────────────────────────────────────────────
// 2026-12-25 实测：d.design 的 Agent 渠道（网页 Cookie 会话）对 `model` / `modelId`
// 直接回 HTTP 200 + `event:error` + errorCode=CHAT_MODEL_NOT_ALLOWED
//   「此接口由服务端选模，请移除 model 和 modelId 参数」
// 站点自己的 agent SDK 在这条渠道也 delete body.model/modelId（usesChannelEconomyChat）,
// 服务端随后选经济档模型（实测 qwen3.8-max）。
// 插件按账号记忆一次：首次命中就剥 model 重发；之后同账号直接不带 model，不再白撞一次。
const ECONOMY_TTL_MS = 30 * 60_000
const economyAccounts = new Map()

function accountKeyOf(credential) {
  const cookie = String(credential?.cookie ?? "")
  if (!cookie) return ""
  return createHash("sha256").update(cookie).digest("hex").slice(0, 16)
}

/** 该账号当前是否已被判定为「服务端选模」渠道；命中返回记录，否则 null。 */
export function channelEconomyState(credential) {
  const key = accountKeyOf(credential)
  if (!key) return null
  const hit = economyAccounts.get(key)
  if (!hit) return null
  if (Date.now() - hit.at > ECONOMY_TTL_MS) {
    economyAccounts.delete(key)
    return null
  }
  return hit
}

/** 记录「该渠道由服务端选模」，可带上观察到的服务端模型名。 */
export function rememberChannelEconomy(credential, servedModel = "") {
  const key = accountKeyOf(credential)
  if (!key) return
  const previous = economyAccounts.get(key)
  economyAccounts.set(key, {
    at: Date.now(),
    servedModel: String(servedModel || previous?.servedModel || ""),
  })
}

/** 测试用：清空渠道记忆，避免用例之间串扰。 */
export function resetChannelEconomy() {
  economyAccounts.clear()
}

/** SSE/JSON 文本里服务端实际选用的模型名（首个出现的 model 字段）。 */
function servedModelOf(text) {
  const match = /"model"\s*:\s*"([^"]+)"/.exec(String(text ?? ""))
  return match ? match[1] : ""
}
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
      const credential = runtimeCredential(await getAuth(), fetcher)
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
          // 渠道经济档（服务端选模）：已被判定的账号直接不带 model；否则先按用户选择发，
          // 被上游以 CHAT_MODEL_NOT_ALLOWED 拒绝后剥掉 model/modelId 重发一次（首个请求未生成内容）。
          const economyHit = channelEconomyState(credential)
          const hasModelField = Boolean(parsedBody?.model)
          let includeModel = hasModelField && !economyHit
          // 经济档单次预算只有约 64K token：输出参数先钳到安全值（宿主可能按旧的上报值发 65K/128K）。
          // 上游仍报「总上限」时再降到 4096 重试一次；两次都被拒才如实报 400。
          let outputCap = ECONOMY_OUTPUT_TOKENS
          let limitRetryAllowed = true
          const buildBody = (withModel) => {
            if (!parsedBody) return requestBody
            const body = { ...parsedBody }
            if (!withModel) { delete body.model; delete body.modelId }
            for (const field of ["max_completion_tokens", "max_tokens"]) {
              const value = Number(body[field])
              if (body[field] != null && Number.isFinite(value) && value > outputCap) body[field] = outputCap
            }
            return JSON.stringify(body)
          }
          let servedModel = economyHit?.servedModel ?? ""
          const modelHint = () => (includeModel ? requestedModel || parsedBody?.model : servedModel || requestedModel || parsedBody?.model)
          // 只在「这一轮仍带 model」时允许一次经济档重发，避免无限循环。
          let economyRetryAllowed = includeModel
          // chat 走的是原始 fetch（不进 http.request），所以 401 的自愈要在这里也挂一次
          let chatHealed = false
          const markEconomy = (raw) => {
            if (!economyRetryAllowed) return false
            economyRetryAllowed = false
            includeModel = false
            servedModel = servedModel || servedModelOf(raw)
            rememberChannelEconomy(credential, servedModel)
            return true
          }
          const tagEconomy = (response) => {
            if (!economyHit && economyRetryAllowed) return response
            try {
              response.headers.set("x-ddesign-model-source", "server")
              if (requestedModel) response.headers.set("x-ddesign-requested-model", requestedModel)
              if (servedModel) response.headers.set("x-ddesign-served-model", servedModel)
            } catch {}
            return response
          }
          for (;;) {
            const response = await fetcherOf(credential)(`${AGENT_BASE}/chat/completions`, {
              method: "POST",
              headers,
              body: buildBody(includeModel),
              signal: init?.signal,
            })
            if (response.status === 401) {
              await response.body?.cancel?.().catch(() => {})
              // 会话可能只是旧了：用 healer 换一份新会话再发一次，换不动才按登录失效报
              if (!chatHealed && typeof credential.healer === "function") {
                chatHealed = true
                const next = await credential.healer(credential, { signal: init?.signal }).catch(() => null)
                if (next?.cookie && next.cookie !== credential.cookie) {
                  headers.set("cookie", String(next.cookie))
                  if (next.csrf) {
                    headers.set("x-csrf-token", String(next.csrf))
                    headers.set("x-xsrf-token", String(next.csrf))
                  }
                  continue
                }
              }
              return chatErrorResponse(401, "堆友登录已失效，请在 magpie 里重新登录。")
            }
            if (!response.ok) {
              const detail = await readTextWithIdle(response, 15_000).catch(() => "")
              if (isChannelEconomyRejection(detail) && markEconomy(detail)) continue
              if (isContextLimitRejection(detail) && limitRetryAllowed) { limitRetryAllowed = false; outputCap = 4096; continue }
              return chatErrorResponse(response.status, `堆友返回 ${response.status}${detail ? `：${String(detail).slice(0, 300)}` : ""}`)
            }
            // 上游的 content-type 恒为 text/event-stream：非流式请求要聚合成 JSON，
            // 流式请求要过滤掉开头的 event:meta 事件，宿主才能解析。
            const ctype = String(response.headers.get("content-type") ?? "")
            if (!wantStream) {
              const text = await readTextWithIdle(response)
              if (isChannelEconomyRejection(text) && markEconomy(text)) continue
              if (isContextLimitRejection(text) && limitRetryAllowed) { limitRetryAllowed = false; outputCap = 4096; continue }
              const broken = upstreamErrorFromText(text)
              if (broken) return broken
              const payload = readChatPayload(text)
              if (!payload.length) return errorResponse(new Error("堆友返回了无法解析的内容"), "堆友返回了无法解析的内容")
              // 空回复先判再构造，别白造一个马上丢弃的 Response（audit-149 B9）。
              if (isEmptyReply(payload)) {
                return chatErrorResponse(502, "堆友返回了空回复（模型没有输出内容），可以重试一次")
              }
              // 服务端选模时把观察到的模型名记下来，下次请求的响应头/记忆都更准确。
              if (!includeModel) {
                servedModel = servedModel || servedModelOf(text)
                if (servedModel) rememberChannelEconomy(credential, servedModel)
              }
              return tagEconomy(jsonFromPayload(payload, modelHint()))
            }
            if (!/text\/event-stream/i.test(ctype)) {
              const text = await readTextWithIdle(response)
              if (isChannelEconomyRejection(text) && markEconomy(text)) continue
              if (isContextLimitRejection(text) && limitRetryAllowed) { limitRetryAllowed = false; outputCap = 4096; continue }
              const broken = upstreamErrorFromText(text)
              if (broken) return broken
              const payload = readChatPayload(text)
              if (!payload.length) return errorResponse(new Error("堆友返回了无法解析的内容"), "堆友返回了无法解析的内容")
              if (isEmptyReply(payload)) {
                return chatErrorResponse(502, "堆友返回了空回复（模型没有输出内容），可以重试一次")
              }
              if (!includeModel) {
                servedModel = servedModel || servedModelOf(text)
                if (servedModel) rememberChannelEconomy(credential, servedModel)
              }
              return tagEconomy(sseFromPayload(payload, modelHint()))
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
            let retrySameRequest = false
            let cur = await readWithIdle(reader)
            for (;;) {
              if (cur.value) { buffered.push(cur.value); acc += decoder.decode(cur.value, { stream: true }) }
              // 渠道经济档要先于错误判据：上游把「请移除 model」放在 event:error 帧里，
              // 若先走 upstreamErrorFromText 会把它当 502 上抛（本 bug 的直接原因）。
              if (isChannelEconomyRejection(acc) && markEconomy(acc)) {
                await reader.cancel().catch(() => {})
                retrySameRequest = true
                break
              }
              if (isContextLimitRejection(acc) && limitRetryAllowed) {
                await reader.cancel().catch(() => {})
                limitRetryAllowed = false
                outputCap = 4096
                retrySameRequest = true
                break
              }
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
            if (retrySameRequest) continue
            if (!sawContent) {
              await reader.cancel().catch(() => {})
              return chatErrorResponse(502, "堆友返回了空回复（模型没有输出内容），可以重试一次")
            }
            // 上游异常：stream:true 却回裸 JSON（无任何 data: 行）。按 SSE 透传宿主会解析出 0 事件，
            // 这里聚合成规范 SSE（与非流式同口径），别给假流（audit-145 P3-8）。
            if (!/(^|\n)[ \t]*data:/i.test(acc)) {
              await reader.cancel().catch(() => {})
              return tagEconomy(sseFromPayload(readChatPayload(acc), modelHint()))
            }
            return tagEconomy(new Response(filterSseStream(replayStream(buffered, reader, streamDone)), {
              status: 200,
              headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
            }))
          }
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

// 兼容旧导入面（tests 与 index 仍从 auth.mjs 取这些钩子）。
export { usageHook, actionHook, checkinHook } from "./usage.mjs"
export { refSourcesOf, modelKnown, parseMediaRequest, filesToSources, firstMedia } from "./media-handlers.mjs"
