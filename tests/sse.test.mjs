import test from "node:test"
import assert from "node:assert/strict"

import { aggregateChat, filterSseStream, parseSse, readChatPayload } from "../src/sse.mjs"

test("parseSse 跳过 [DONE] 与 meta 事件，只留 data", () => {
  const text = [
    "event:meta",
    'data:{"traceId":"t1"}',
    "",
    'data: {"id":"chatcmpl-1","choices":[{"index":0,"delta":{"role":"assistant"}}]}',
    "",
    "data: [DONE]",
    "",
  ].join("\n")
  const events = parseSse(text)
  assert.equal(events.length, 2)
  assert.equal(events[0].traceId, "t1")
  assert.equal(events[1].id, "chatcmpl-1")
})

test("aggregateChat 拼接 content 与 reasoning_content，归一化 finish_reason", () => {
  const payload = aggregateChat([
    { id: "c1", created: 1, choices: [{ index: 0, delta: { role: "assistant", content: "", reasoning_content: "想" } }] },
    { id: "c1", choices: [{ index: 0, delta: { content: "你" } }] },
    { id: "c1", choices: [{ index: 0, delta: { content: "好" }, finish_reason: "MAX_TOKENS" }] },
    { id: "c1", usage: { total_tokens: 3 } },
  ], { model: "qwen3.8-flash" })
  assert.equal(payload.id, "c1")
  assert.equal(payload.model, "qwen3.8-flash")
  assert.equal(payload.choices[0].message.content, "你好")
  assert.equal(payload.choices[0].message.reasoning_content, "想")
  assert.equal(payload.choices[0].finish_reason, "length")
  assert.deepEqual(payload.usage, { total_tokens: 3 })
})

test("readChatPayload 兼容裸 JSON 与 SSE", () => {
  assert.deepEqual(readChatPayload('{"a":1}'), [{ a: 1 }])
  assert.equal(readChatPayload('data:{"a":1}\n\ndata:{"b":2}\n\n').length, 2)
  assert.deepEqual(readChatPayload(""), [])
})

test("filterSseStream 过滤 meta 事件并保留 message 流", async () => {
  const input = [
    "event:meta",
    'data:{"traceId":"t1"}',
    "",
    'data:{"id":"c1","choices":[{"index":0,"delta":{"content":"a"}}]}',
    "",
    'data:{"id":"c1","choices":[{"index":0,"delta":{"content":"b"}}]}',
    "",
    "data: [DONE]",
    "",
  ].join("\n")
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(input))
      controller.close()
    },
  })
  const text = await new Response(filterSseStream(stream)).text()
  assert.equal(text.includes("traceId"), false)
  assert.equal(text.includes('"a"'), true)
  assert.equal(text.includes('"b"'), true)
  assert.equal(text.includes("[DONE]"), true)
})

test("filterSseStream data 先于 event 的 meta 整体丢弃，不粘连下一事件（audit-143 P3-1）", async () => {
  const enc = new TextEncoder()
  const content = 'data: {"choices":[{"index":0,"delta":{"content":"hello"}}]}\n\n'
  const input = 'data: {"traceId":"t"}\nevent: meta\n\n' + content
  const stream = new ReadableStream({ start(c) { c.enqueue(enc.encode(input)); c.close() } })
  const text = await new Response(filterSseStream(stream)).text()
  assert.equal(text.includes("traceId"), false, "data-first 的 meta 数据须随事件整体丢弃，不得提前漏出")
  assert.equal(text.includes("hello"), true, "后续内容事件须保留")
  assert.match(text, /data: \{"choices"[^\n]*\n\n/, "内容事件须独立成事件（有空行分隔），不与 meta 粘连")
})

test("filterSseStream/parseSse 兼容单独 CR 行结束符（audit-145 P3-4）", async () => {
  const enc = new TextEncoder()
  const input = 'event:meta\rdata: {"t":1}\r\rdata: {"a":1}\r\r'
  const stream = new ReadableStream({ start(c) { c.enqueue(enc.encode(input)); c.close() } })
  const text = await new Response(filterSseStream(stream)).text()
  assert.equal(text.includes('"t"'), false, "CR-only 的 meta 须丢弃")
  assert.equal(text.includes('"a"'), true, "CR-only 的内容须保留，不得整段静默丢失")
  assert.deepEqual(parseSse(input), [{ t: 1 }, { a: 1 }], "parseSse 认单独 CR：两个 data 事件都解析出来（parseSse 不按事件名过滤，meta 过滤在 filterSseStream）")
})

test("filterSseStream 缺空行分隔时新事件名先冲刷上一事件，meta 不粘进内容（audit-145 P3-5）", async () => {
  const enc = new TextEncoder()
  const input = 'event:meta\ndata: {"t":1}\nevent:content\ndata: {"a":1}\n\n'
  const stream = new ReadableStream({ start(c) { c.enqueue(enc.encode(input)); c.close() } })
  const text = await new Response(filterSseStream(stream)).text()
  assert.equal(text.includes('"t"'), false, "meta 数据不得粘进内容事件")
  assert.match(text, /data: \{"a":1\}\n\n/, "内容须独立成事件")
})

test("filterSseStream 宽容识别 EVENT:/前导空白事件名，并保留非忽略事件名（audit-145 P3-6/7）", async () => {
  const enc = new TextEncoder()
  const run = async (input) => {
    const stream = new ReadableStream({ start(c) { c.enqueue(enc.encode(input)); c.close() } })
    return new Response(filterSseStream(stream)).text()
  }
  const upper = await run('EVENT:meta\ndata: {"t":1}\n\ndata: {"a":1}\n\n')
  assert.equal(upper.includes('"t"'), false, "大写 EVENT:meta 须识别并丢弃")
  const spaced = await run(' event:meta\ndata: {"t":1}\n\ndata: {"a":1}\n\n')
  assert.equal(spaced.includes('"t"'), false, "前导空白 event:meta 须识别并丢弃")
  const err = await run('event:error\ndata: {"error":"x"}\n\n')
  assert.match(err, /event:error/, "非忽略事件名须保留，宿主可判别 error 事件")
  assert.match(err, /"error":"x"/, "错误 data 须保留")
})

test("filterSseStream CRLF 跨 chunk 不拆成两个换行（audit-145 P3-4 回归）", async () => {
  const enc = new TextEncoder()
  const stream = new ReadableStream({
    start(c) {
      c.enqueue(enc.encode('data: {"a":1}\r'))
      c.enqueue(enc.encode('\n\r\n'))
      c.close()
    },
  })
  const text = await new Response(filterSseStream(stream)).text()
  assert.match(text, /data: \{"a":1\}\n\n/, "跨块 CRLF 须当一个行结束符，内容完整")
})

test("aggregateChat 乱序/缺 index 的 tool_calls 分片压实成稠密数组，不出 [null,…]", () => {
  const out = aggregateChat([
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 2, id: "t2", function: { name: "f2", arguments: "{}" } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "t0", function: { name: "f0", arguments: "{}" } }] } }] },
  ])
  const calls = out.choices[0].message.tool_calls
  assert.equal(calls.length, 2)
  assert.ok(calls.every(Boolean), "不允许稀疏槽位")
  assert.equal(JSON.stringify(calls).includes("null"), false)
})

test("aggregateChat n>1：按 choice.index 分桶，其余分支不静默丢（audit-109 P3-9）", () => {
  const out = aggregateChat([
    { id: "c1", choices: [{ index: 0, delta: { role: "assistant", content: "A" } }, { index: 1, delta: { role: "assistant", content: "B" } }] },
    { id: "c1", choices: [{ index: 1, delta: { content: "2" }, finish_reason: "stop" }, { index: 0, delta: { content: "1" }, finish_reason: "stop" }] },
  ])
  assert.equal(out.choices.length, 2)
  assert.equal(out.choices[0].index, 0)
  assert.equal(out.choices[0].message.content, "A1")
  assert.equal(out.choices[1].index, 1)
  assert.equal(out.choices[1].message.content, "B2")
  assert.equal(out.choices[1].finish_reason, "stop")
})

test("aggregateChat 缺 choice.index 的续片跟随最近显式 index，n>1 不落孤儿坏调用（第十一轮）", () => {
  const out = aggregateChat([
    { choices: [{ index: 1, delta: { tool_calls: [{ index: 0, id: "b", function: { name: "f1", arguments: '{"q":' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: "2}" } }] } }] },
  ])
  assert.equal(out.choices.length, 1, "不得在 choice 0 造孤儿")
  assert.equal(out.choices[0].index, 1)
  assert.equal(out.choices[0].message.tool_calls[0].function.arguments, '{"q":2}')
  // 单 choice 流缺 index 仍落 0（常见形态不变）
  const single = aggregateChat([
    { choices: [{ delta: { content: "你" } }] },
    { choices: [{ delta: { content: "好" } }] },
  ])
  assert.equal(single.choices.length, 1)
  assert.equal(single.choices[0].message.content, "你好")
})

test("aggregateChat 工具名：上游每帧重复全量 name 不拼成双份（audit-109 P3-13）", () => {
  const out = aggregateChat([
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "t0", function: { name: "get_weather", arguments: '{"ci' } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { name: "get_weather", arguments: 'ty":"BJ"}' } }] } }] },
  ])
  const call = out.choices[0].message.tool_calls[0]
  assert.equal(call.function.name, "get_weather")
  assert.equal(call.function.arguments, '{"city":"BJ"}')
})

test("aggregateChat 工具名：前缀真分片不被静默丢弃（audit-111 P2-1）", () => {
  // "ab"+"a"：新片是已累积名的前缀，旧启发式落入隐式 else 被丢；真分片必须拼接
  const out = aggregateChat([
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "t0", function: { name: "ab", arguments: "{}" } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { name: "a", arguments: "" } }] } }] },
  ])
  assert.equal(out.choices[0].message.tool_calls[0].function.name, "aba")
  // 累积增长（新片包含已累积）仍覆盖，不拼成 "do_do_it"
  const grown = aggregateChat([
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "t0", function: { name: "do_", arguments: "" } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { name: "do_it", arguments: "" } }] } }] },
  ])
  assert.equal(grown.choices[0].message.tool_calls[0].function.name, "do_it")
})

test("aggregateChat 工具调用 index 缺失/非数字：续片并入最后槽，不拆成两条坏调用（audit-115 P3-2）", () => {
  const out = aggregateChat([
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "t0", function: { name: "do_it", arguments: '{"a"' } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ function: { arguments: ":1}" } }] } }] },
  ])
  const calls = out.choices[0].message.tool_calls
  assert.equal(calls.length, 1, "缺 index 的续片不能落新槽")
  assert.equal(calls[0].function.arguments, '{"a":1}')
  const bad = aggregateChat([
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "t0", function: { name: "f", arguments: "{}" } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: "abc", function: { arguments: "" } }] } }] },
  ])
  assert.equal(bad.choices[0].message.tool_calls.length, 1, "非数字 index 无 id 并入最后槽而非被静默丢弃")
  // null/"" 被 Number 转成 0：带 id 的新调用不能并进槽 0（audit-117 P3-2）
  for (const badIndex of [null, ""]) {
    const two = aggregateChat([
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "a", function: { name: "f1", arguments: "{}" } }] } }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: badIndex, id: "b", function: { name: "f2", arguments: "{}" } }] } }] },
    ])
    const calls2 = two.choices[0].message.tool_calls
    assert.equal(calls2.length, 2, `index=${JSON.stringify(badIndex)} 带 id 应开新槽`)
    assert.equal(calls2[1].function.name, "f2")
  }
  // -1 / 1.5 是有限数但当槽位用是数组属性，压实会整条静默丢失——保调用不丢（audit-117 P3-1）
  for (const badIndex of [-1, 1.5]) {
    const kept = aggregateChat([
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "a", function: { name: "f1", arguments: "{}" } }] } }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: badIndex, id: "b", function: { name: "f2", arguments: "{}" } }] } }] },
    ])
    const calls = kept.choices[0].message.tool_calls
    assert.equal(calls.length, 2, `index=${badIndex} 有限但非法应开新槽保留`)
    assert.equal(calls[1].function.name, "f2")
  }
  // 同 index 带不同新 id：新调用开新槽，不能覆盖 id + 拼 name 合成坏调用（第十轮）
  const takeover = aggregateChat([
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "a", function: { name: "f1", arguments: "{}" } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "b", function: { name: "f2", arguments: "{}" } }] } }] },
  ])
  const tk = takeover.choices[0].message.tool_calls
  assert.equal(tk.length, 2, "同 index 新 id 应开新槽")
  assert.equal(tk[0].id, "a")
  assert.equal(tk[0].function.name, "f1")
  assert.equal(tk[1].id, "b")
  assert.equal(tk[1].function.name, "f2")
  // 同 id 全量重发帧仍 no-op
  const resend = aggregateChat([
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "a", function: { name: "f1", arguments: "{}" } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "a", function: { name: "f1", arguments: "" } }] } }] },
  ])
  assert.equal(resend.choices[0].message.tool_calls.length, 1)
  assert.equal(resend.choices[0].message.tool_calls[0].function.name, "f1")
  // 带 id 的无 index 多帧续片：同 id 并入，不能每帧开新槽拆成 N 条坏调用（audit-119 P2-1）
  const idCont = aggregateChat([
    { choices: [{ index: 0, delta: { tool_calls: [{ id: "A", function: { name: "f", arguments: '{"a":' } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ id: "A", function: { arguments: "1}" } }] } }] },
  ])
  const ic = idCont.choices[0].message.tool_calls
  assert.equal(ic.length, 1, "同 id 续片必须并入")
  assert.equal(ic[0].function.arguments, '{"a":1}')
  // 交错无 index 续片：按 id 找回自己的槽（a、b、a 续片）
  const inter = aggregateChat([
    { choices: [{ index: 0, delta: { tool_calls: [{ id: "a", function: { name: "fa", arguments: '{"x":' } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ id: "b", function: { name: "fb", arguments: '{"y":' } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ id: "a", function: { arguments: "1}" } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ id: "b", function: { arguments: "2}" } }] } }] },
  ])
  const it = inter.choices[0].message.tool_calls
  assert.equal(it.length, 2)
  assert.equal(it[0].function.arguments, '{"x":1}')
  assert.equal(it[1].function.arguments, '{"y":2}')
  // 超大 index：2^32-1 是数组属性会静默丢、1e8 会让压实遍历亿级槽——越界走兜底保留（audit-119 P3-1/P3-2）
  for (const huge of [4294967295, 100000000]) {
    const t0 = Date.now()
    const kept = aggregateChat([
      { choices: [{ index: 0, delta: { tool_calls: [{ index: huge, id: "a", function: { name: "f", arguments: "{}" } }] } }] },
    ])
    assert.ok(Date.now() - t0 < 1000, `index=${huge} 不得挂死`)
    assert.equal(kept.choices[0].message.tool_calls.length, 1, `index=${huge} 调用必须保留`)
  }
  // takeover 后的续片路由：index=0 新 id 开新槽后，同 index 无 id 续片要进新槽（audit-119 P3-3）
  const tkCont = aggregateChat([
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "a", function: { name: "f1", arguments: '{"a":1}' } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "b", function: { name: "f2", arguments: '{"b":' } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: "2}" } }] } }] },
  ])
  const tc = tkCont.choices[0].message.tool_calls
  assert.equal(tc.length, 2)
  assert.equal(tc[0].function.arguments, '{"a":1}')
  assert.equal(tc[1].function.arguments, '{"b":2}')
  // 同 id 已在他槽 = 续片并入（合法分支也查 byId）：takeover 后旧调用迟到带 id 帧归旧槽（audit-121 P3-1）
  const lateId = aggregateChat([
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "a", function: { name: "fa", arguments: "A1" } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "b", function: { name: "fb", arguments: "B1" } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "a", function: { arguments: "A2" } }] } }] },
  ])
  const li = lateId.choices[0].message.tool_calls
  assert.equal(li.length, 2, "迟到同 id 帧不得开第三槽")
  assert.equal(li[0].function.arguments, "A1A2")
  assert.equal(li[1].function.arguments, "B1")
  // 同 id 异 index 矛盾帧归并单条
  const diffIdx = aggregateChat([
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "a", function: { name: "f", arguments: "A1" } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 1, id: "a", function: { arguments: "A2" } }] } }] },
  ])
  assert.equal(diffIdx.choices[0].message.tool_calls.length, 1)
  assert.equal(diffIdx.choices[0].message.tool_calls[0].function.arguments, "A1A2")
  // 混合拆分：index0 a → 无index b → index0 b → 无index b，b 必须单条
  const mixed = aggregateChat([
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "a", function: { name: "fa", arguments: "A1" } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ id: "b", function: { name: "fb", arguments: "B1" } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "b", function: { arguments: "B2" } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ id: "b", function: { arguments: "B3" } }] } }] },
  ])
  const mx = mixed.choices[0].message.tool_calls
  assert.equal(mx.length, 2)
  assert.equal(mx.find((c) => c.id === "b").function.arguments, "B1B2B3")
  // 稀疏洞拆分：index3 a → 无index a → index0 a，单条
  const sparse = aggregateChat([
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 3, id: "a", function: { name: "f", arguments: "A3" } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ id: "a", function: { arguments: "A1" } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "a", function: { arguments: "A2" } }] } }] },
  ])
  const sp = sparse.choices[0].message.tool_calls
  assert.equal(sp.length, 1)
  assert.equal(sp[0].function.arguments, "A3A1A2")
  // 纯空白 index 视为缺失，不得被 Number 转成 0 落槽 0（audit-121 P3-4）
  const ws = aggregateChat([
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "a", function: { name: "f1", arguments: "{}" } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: "  ", id: "b", function: { name: "f2", arguments: "{}" } }] } }] },
  ])
  assert.equal(ws.choices[0].message.tool_calls.length, 2)
  // 同 id 异 index 归并后，该 index 的无 id 续片不得成孤儿空槽（第十二轮）
  const orphan = aggregateChat([
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "a", function: { name: "f", arguments: "A1" } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 1, id: "a", function: { arguments: "A2" } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 1, function: { arguments: "A3" } }] } }] },
  ])
  const or = orphan.choices[0].message.tool_calls
  assert.equal(or.length, 1, "无 id 续片必须并入归并槽，不得开孤儿")
  assert.equal(or[0].function.arguments, "A1A2A3")
  // takeover → 迟到旧 id 帧 → 新调用无 id 续片：map 不得被迟到帧覆盖回旧槽（audit-123 P2-1）
  const s1 = aggregateChat([
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "a", function: { name: "fa", arguments: '{"k":' } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "b", function: { name: "fb", arguments: '{"x":1}' } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "a", function: { arguments: "2}" } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: "!" } }] } }] },
  ])
  const s1c = s1.choices[0].message.tool_calls
  assert.equal(s1c.length, 2)
  assert.equal(s1c.find((c) => c.id === "a").function.arguments, '{"k":2}', "迟到旧 id 帧归旧槽")
  assert.equal(s1c.find((c) => c.id === "b").function.arguments, '{"x":1}!', "新调用无 id 续片不得被灌进旧槽")
  // 迟到旧 id 帧落在异 index：后续该 index 无 id 续片归旧槽，不污染他调用（audit-123 P3-2）
  const s3 = aggregateChat([
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "a", function: { name: "fa", arguments: "A" } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "b", function: { name: "fb", arguments: "{}" } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 1, id: "a", function: { arguments: "Z" } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 1, function: { arguments: "Y" } }] } }] },
  ])
  const s3c = s3.choices[0].message.tool_calls
  assert.equal(s3c.find((c) => c.id === "a").function.arguments, "AZY")
  assert.equal(s3c.find((c) => c.id === "b").function.arguments, "{}", "B 不得被污染")
})

test("aggregateChat choice.index 空白串/负数/小数：与 tool 层守卫对齐（audit-123 P3-4/P3-5）", () => {
  // 空白串视为缺失，跟随最近显式 index，n>1 不误归 choice 0
  const ws = aggregateChat([
    { choices: [{ index: 1, delta: { content: "one" } }] },
    { choices: [{ index: "   ", delta: { content: "-cont" } }] },
  ])
  assert.equal(ws.choices.length, 1)
  assert.equal(ws.choices[0].index, 1)
  assert.equal(ws.choices[0].message.content, "one-cont")
  // 负数/小数不再开桶居首，回落最近显式（默认 0）
  const neg = aggregateChat([
    { choices: [{ index: -1, delta: { content: "N" } }] },
    { choices: [{ index: 1.5, delta: { content: "F" } }] },
    { choices: [{ index: 0, delta: { content: "Z" } }] },
  ])
  assert.deepEqual(neg.choices.map((c) => c.index), [0])
  assert.equal(neg.choices[0].message.content, "NFZ")
})
