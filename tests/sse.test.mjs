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
