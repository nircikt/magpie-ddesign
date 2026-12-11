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
})
