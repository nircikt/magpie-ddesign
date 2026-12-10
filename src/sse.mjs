// 堆友的 /chat/completions 不管 stream 传什么，都回 `content-type: text/event-stream`：
//   - stream:false 时是一条裸 JSON（外面没有 data: 前缀）；
//   - stream:true 时是标准 SSE，但开头多一个 `event:meta` 事件（只有 traceId）。
// magpie 的宿主按 SSE 解析，裸 JSON 和 meta 事件都会让它报 "did not stream: 响应解析失败"。
// 这里统一成宿主能吃的形状：非流式聚合成 chat.completion JSON，流式过滤掉 meta 事件。

function safeJson(text) {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

/** 解析 SSE 文本，返回每个 data 事件的 JSON；`[DONE]` 与无法解析的行跳过。 */
export function parseSse(text) {
  const events = []
  let data = []
  const flush = () => {
    if (!data.length) return
    const payload = data.join("\n").trim()
    data = []
    if (!payload || payload === "[DONE]") return
    const parsed = safeJson(payload)
    if (parsed) events.push(parsed)
  }
  for (const raw of String(text ?? "").split(/\r?\n/)) {
    if (raw === "") { flush(); continue }
    if (raw.startsWith(":")) continue
    if (raw.startsWith("data:")) data.push(raw.slice(5).trim())
  }
  flush()
  return events
}

function normalizeFinish(reason) {
  const value = String(reason ?? "").toLowerCase()
  if (value === "max_tokens" || value === "length") return "length"
  if (value === "tool_calls" || value === "tool_call") return "tool_calls"
  if (value === "stop" || value === "end_turn") return "stop"
  return reason ?? null
}

/** 把一串 chunk（或一条裸 JSON）聚合成非流式的 chat.completion。 */
export function aggregateChat(chunks, { model } = {}) {
  const output = {
    id: "",
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: model ?? "",
    choices: [{ index: 0, message: { role: "assistant", content: "" }, finish_reason: null }],
  }
  for (const chunk of chunks) {
    if (!chunk || typeof chunk !== "object") continue
    if (chunk.id && !output.id) output.id = String(chunk.id)
    if (chunk.created) output.created = Number(chunk.created) || output.created
    if (chunk.model) output.model = String(chunk.model)
    if (chunk.usage) output.usage = chunk.usage
    const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : null
    if (!choice) continue
    const delta = choice.delta ?? choice.message ?? {}
    const message = output.choices[0].message
    if (delta.role) message.role = String(delta.role)
    if (typeof delta.content === "string") message.content += delta.content
    if (typeof delta.reasoning_content === "string") message.reasoning_content = (message.reasoning_content ?? "") + delta.reasoning_content
    // 工具调用是按 index 分片下发的，必须拼起来；丢掉它等于把声明的 toolcall 能力作废。
    if (Array.isArray(delta.tool_calls)) {
      message.tool_calls = Array.isArray(message.tool_calls) ? message.tool_calls : []
      for (const call of delta.tool_calls) {
        const index = Number(call?.index ?? message.tool_calls.length)
        const slot = message.tool_calls[index] ?? { id: "", type: "function", function: { name: "", arguments: "" } }
        if (call?.id) slot.id = String(call.id)
        if (call?.type) slot.type = String(call.type)
        if (call?.function?.name) slot.function.name += String(call.function.name)
        if (typeof call?.function?.arguments === "string") slot.function.arguments += call.function.arguments
        message.tool_calls[index] = slot
      }
    }
    if (choice.finish_reason) output.choices[0].finish_reason = normalizeFinish(choice.finish_reason)
  }
  if (!output.id) output.id = `chatcmpl-${Date.now()}`
  // 分片乱序/缺 index 会留下稀疏槽位，JSON.stringify 出 [null,…]；压实成稠密数组
  if (Array.isArray(output.choices[0].message.tool_calls)) {
    output.choices[0].message.tool_calls = output.choices[0].message.tool_calls.filter(Boolean)
    if (!output.choices[0].message.tool_calls.length) delete output.choices[0].message.tool_calls
  }
  return output
}

/** 上游响应是裸 JSON 还是 SSE，统一成可消费的事件数组。 */
export function readChatPayload(text) {
  const trimmed = String(text ?? "").trim()
  if (!trimmed) return []
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    const parsed = safeJson(trimmed)
    if (!parsed) return []
    return Array.isArray(parsed) ? parsed : [parsed]
  }
  return parseSse(trimmed)
}

/** 只跳过确知没有内容的事件名；`error` 之类要放行，否则错误信息会在流里凭空消失。 */
const IGNORED_EVENTS = new Set(["meta", "ping", "heartbeat", "keep-alive", "keepalive"])

/** 过滤 SSE 流里没有正文的事件（meta/ping），其余原样交给宿主。 */
export function filterSseStream(body) {
  if (!body) return body
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  let buffer = ""
  let skipping = false
  return body.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      buffer += decoder.decode(chunk, { stream: true })
      let index
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index + 1)
        buffer = buffer.slice(index + 1)
        const trimmed = line.replace(/\r?\n$/, "")
        if (trimmed.startsWith("event:")) {
          skipping = IGNORED_EVENTS.has(trimmed.slice(6).trim().toLowerCase())
          continue
        }
        if (trimmed === "") {
          if (!skipping) controller.enqueue(encoder.encode("\n"))
          skipping = false
          continue
        }
        if (skipping) continue
        controller.enqueue(encoder.encode(`${trimmed}\n`))
      }
    },
    flush(controller) {
      if (buffer && !skipping) controller.enqueue(encoder.encode(buffer))
      controller.enqueue(encoder.encode("\n"))
    },
  }))
}
