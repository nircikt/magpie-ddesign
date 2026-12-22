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
  for (const raw of String(text ?? "").replace(/\r\n?/g, "\n").split("\n")) {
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

/** 把一串 chunk（或一条裸 JSON）聚合成非流式的 chat.completion。
 *  按 choice.index 分桶：n>1 时其余分支不能静默丢（audit-109 P3-9）。 */
export function aggregateChat(chunks, { model } = {}) {
  const output = {
    id: "",
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: model ?? "",
    choices: [],
  }
  const byIndex = new Map()
  // 上游 index → 实际槽位：复用槽的新调用（takeover）之后，同 index 的续片要路由到新槽
  const slotMaps = new WeakMap()
  // 缺 choice.index 的续片跟随最近一个显式 index：n>1 时恒落 0 会把别的 choice 的续片
  // 变成 choice 0 的孤儿坏调用、原调用 args 永远不完整（第十一轮自检）
  let lastChoice = 0
  const choiceAt = (index) => {
    if (!byIndex.has(index)) byIndex.set(index, { index, message: { role: "assistant", content: "" }, finish_reason: null })
    return byIndex.get(index)
  }
  for (const chunk of chunks) {
    if (!chunk || typeof chunk !== "object") continue
    if (chunk.id && !output.id) output.id = String(chunk.id)
    if (chunk.created) output.created = Number(chunk.created) || output.created
    if (chunk.model) output.model = String(chunk.model)
    if (chunk.usage) output.usage = chunk.usage
    const list = Array.isArray(chunk.choices) ? chunk.choices : []
    for (const choice of list) {
      if (!choice || typeof choice !== "object") continue
      // choice 层与 tool 层对齐：空白串视为缺失、index 只认非负整数（病态负数/小数不再开桶居首）
      const hasIndex = choice.index != null && String(choice.index).trim() !== ""
      const rawIndex = hasIndex ? Number(choice.index) : lastChoice
      const validChoice = Number.isInteger(rawIndex) && rawIndex >= 0
      const ci = validChoice ? rawIndex : lastChoice
      if (hasIndex && validChoice) lastChoice = rawIndex
      const target = choiceAt(ci)
      const delta = choice.delta ?? choice.message ?? {}
      const message = target.message
      if (delta.role) message.role = String(delta.role)
      if (typeof delta.content === "string") message.content += delta.content
      if (typeof delta.reasoning_content === "string") message.reasoning_content = (message.reasoning_content ?? "") + delta.reasoning_content
      // 工具调用是按 index 分片下发的，必须拼起来；丢掉它等于把声明的 toolcall 能力作废。
      if (Array.isArray(delta.tool_calls)) {
        message.tool_calls = Array.isArray(message.tool_calls) ? message.tool_calls : []
        for (const call of delta.tool_calls) {
          // 槽位解析（audit-115/117/119/121 四轮 corners 收口）：
          // ⓪ 同 id 已在他槽 = 续片并入该槽（任意分支优先）：takeover 后旧调用迟到带 id 帧、
          //    同 id 异 index 矛盾帧都归并，不写 map（保持 takeover 的 no-id 路由）（audit-121 P3-1）；
          // ① 合法 index = 非负整数且 ≤1024：2^32-1 是数组属性会被压实静默丢，1e8 会让 filter 遍历亿级槽挂死；
          // ② 同 index 带不同新 id = 复用槽的新调用（takeover），开新槽并记住映射，后续同 index 续片路由到新槽；
          // ③ index 缺失/非法（null/空白串/负数/非整数）：异 id = 新调用开槽；无 id = 并入最后槽。
          //    null/""/"  " 被 Number 转成 0 的坑一并堵掉。
          const rawIndex = call?.index == null || (typeof call.index === "string" && call.index.trim() === "") ? NaN : Number(call.index)
          let index
          const byId = call?.id ? message.tool_calls.findIndex((c) => c?.id === String(call.id)) : -1
          if (byId >= 0) {
            index = byId
            // 合法 index 的同 id 归并也要写 map：否则该 index 后续的无 id 续片查不到映射，
            // 落成新空槽孤儿（同 id 异 index 归并后尤为明显，第十二轮自检）。
            // 但**仅在该 index 尚无映射时写**：takeover 已把 map[0] 指向新槽，迟到旧 id 帧
            // 若无条件覆盖回旧槽，会把新调用后续的无 id 续片灌进旧槽（audit-123 P2-1）。
            if (Number.isInteger(rawIndex) && rawIndex >= 0 && rawIndex <= 1024) {
              let map = slotMaps.get(message)
              if (!map) { map = new Map(); slotMaps.set(message, map) }
              if (map.get(rawIndex) === undefined) map.set(rawIndex, byId)
            }
          } else if (Number.isInteger(rawIndex) && rawIndex >= 0 && rawIndex <= 1024) {
            let map = slotMaps.get(message)
            if (!map) { map = new Map(); slotMaps.set(message, map) }
            const mapped = map.get(rawIndex)
            const existing = mapped !== undefined ? message.tool_calls[mapped] : message.tool_calls[rawIndex]
            if (call?.id && existing?.id && existing.id !== String(call.id)) index = message.tool_calls.length
            else index = mapped !== undefined ? mapped : rawIndex
            map.set(rawIndex, index)
          } else {
            index = call?.id ? message.tool_calls.length : Math.max(0, message.tool_calls.length - 1)
          }
          const slot = message.tool_calls[index] ?? { id: "", type: "function", function: { name: "", arguments: "" } }
          if (call?.id) slot.id = String(call.id)
          if (call?.type) slot.type = String(call.type)
          // name 有两种下发形态：真分片（"do_"+"it"）要拼接；上游每帧重复全量 name 则不能拼成双份。
          // 相等=全量重发（no-op）；新片包含已累积=累积增长（覆盖）；其余一律真分片拼接——
          // 前缀片（"ab"+"a"）也是真分片，旧启发式会把它静默丢掉（audit-111 P2-1）。
          // 精确重复的真分片（"a"+"a"）与全量重发不可区分，属固有歧义，留档。
          if (call?.function?.name) {
            const piece = String(call.function.name)
            const current = slot.function.name
            if (!current) slot.function.name = piece
            else if (piece !== current) {
              if (piece.startsWith(current)) slot.function.name = piece
              else slot.function.name = current + piece
            }
          }
          if (typeof call?.function?.arguments === "string") slot.function.arguments += call.function.arguments
          message.tool_calls[index] = slot
        }
      }
      if (choice.finish_reason) target.finish_reason = normalizeFinish(choice.finish_reason)
    }
  }
  output.choices = [...byIndex.values()].sort((a, b) => a.index - b.index)
  if (!output.choices.length) output.choices = [{ index: 0, message: { role: "assistant", content: "" }, finish_reason: null }]
  if (!output.id) output.id = `chatcmpl-${Date.now()}`
  // 分片乱序/缺 index 会留下稀疏槽位，JSON.stringify 出 [null,…]；压实成稠密数组
  for (const choice of output.choices) {
    if (Array.isArray(choice.message.tool_calls)) {
      choice.message.tool_calls = choice.message.tool_calls.filter(Boolean)
      if (!choice.message.tool_calls.length) delete choice.message.tool_calls
    }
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

/** 过滤 SSE 流里没有正文的事件（meta/ping），其余原样交给宿主。
 *  按完整事件（空行分隔）缓冲后再决定保留/丢弃：SSE 允许 data: 先于 event:，
 *  逐行即时输出会在识别 meta 前漏出 data、又因 skipping 吞掉事件分隔符致粘连（audit-143 P3-1）。
 *  行结束符兼容 CRLF 与单独 CR；缺空行分隔时新事件名到达先冲刷上一事件；保留事件名（audit-145 P3-4/5/6/7）。 */
export function filterSseStream(body) {
  if (!body) return body
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  let buffer = ""
  let eventLines = []
  let eventBytes = 0
  let eventName = ""
  let eventLine = ""
  const flushEvent = (controller) => {
    if (eventLines.length && !IGNORED_EVENTS.has(eventName.trim().toLowerCase())) {
      const head = eventLine ? eventLine + "\n" : ""
      controller.enqueue(encoder.encode(head + eventLines.join("\n") + "\n\n"))
    }
    eventLines = []
    eventBytes = 0
    eventName = ""
    eventLine = ""
  }
  const takeLine = (trimmed, controller) => {
    const field = trimmed.replace(/^\s+/, "")
    if (/^event:/i.test(field)) {
      // 上游缺空行分隔时新事件名到达：先按当前名冲刷上一事件，防 meta 数据粘进内容事件（audit-145 P3-5）。
      // 仅当上一事件已命名才冲刷；data-first（名未知）时数据归属即将到来的事件名，不能提前漏出（audit-143 P3-1）。
      if (eventLines.length && eventName) flushEvent(controller)
      eventName = field.slice(6)
      eventLine = trimmed
      return
    }
    eventLines.push(trimmed)
    eventBytes += trimmed.length
    if (eventBytes > MAX_EVENT_BYTES) {
      controller.error(new Error("SSE 单个事件超过 2MiB（上游可能没有按事件分隔），已中止"))
    }
  }
  return body.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      buffer += decoder.decode(chunk, { stream: true })
      // 行结束符归一：CRLF / 单独 CR 都当 \n（SSE 规范允许单独 CR）（audit-145 P3-4）
      buffer = buffer.replace(/\r\n/g, "\n")
      // 末尾悬空 \r 留到下一块：CRLF 跨块时不能拆成两个换行
      let holdCR = false
      if (buffer.endsWith("\r")) { holdCR = true; buffer = buffer.slice(0, -1) }
      buffer = buffer.replace(/\r/g, "\n")
      let index
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index)
        buffer = buffer.slice(index + 1)
        if (line === "") { flushEvent(controller); continue }
        takeLine(line, controller)
      }
      if (holdCR) buffer += "\r"
      // D12 / AC9：未终止的单行 carry 必须有上限，否则上游持续发无换行长行会无限膨胀。
      if (buffer.length > MAX_CARRY_CHARS) {
        controller.error(new Error("SSE 未终止行超过 1MiB，已中止"))
      }
    },
    flush(controller) {
      const tail = buffer.replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/\n$/, "")
      if (tail) takeLine(tail, controller)
      buffer = ""
      flushEvent(controller)
    },
  }))
}

const MAX_CARRY_CHARS = 1024 * 1024
const MAX_EVENT_BYTES = 2 * 1024 * 1024
