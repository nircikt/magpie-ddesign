// 堆豆余额为 0 时，上游 chat 回的是站点自己的 SSE 错误帧：
//   event: error
//   data: {"type":"error","errorCode":"POINT_INSUFFICIENT_BALANCE","content":"堆豆不足，请充值后再试"}
// 这帧既没有 `error` 对象、也没有 `success` 字段，1.2.8 的 `upstreamErrorFromText` 认不出它，
// 于是落到「没有 choices → no内容」分支，给宿主回了 502「堆友返回了空回复」——
// 把「账号欠费」说成「模型没输出」，用户只能看到空回复，看不到真正原因。
//
// 1.2.9 三处钉住：
//   ① classifyUpstreamFailure：POINT_INSUFFICIENT_BALANCE → 402 + credit exhausted（不是 429，避免锁 30 分钟）
//   ② upstreamErrorFromText：`{type:"error", errorCode, content}` 信封被认出，正文取 content
//   ③ loader 真实路径（流式 / 非流式）都不再给 502 空回复，且不透传成 200 假成功

import assert from "node:assert/strict"
import test from "node:test"

import { DDesignPlugin } from "../index.mjs"
import { upstreamErrorFromText } from "../src/auth.mjs"
import { classifyUpstreamFailure } from "../src/http.mjs"

const BALANCE_FRAME = 'event: error\ndata: {"type":"error","errorCode":"POINT_INSUFFICIENT_BALANCE","content":"堆豆不足，请充值后再试"}\n\n'

const getAuth = async () => ({ metadata: { cookie: "sid=abc", csrf: "csrf-1" } })

function stubUpstream(handler) {
  const real = globalThis.fetch
  const calls = []
  globalThis.fetch = async (input, init = {}) => {
    calls.push({ url: String(input), init })
    return handler(String(input), init)
  }
  return {
    calls,
    restore() {
      globalThis.fetch = real
    },
  }
}

const sseResponse = (body) => new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })

async function ask(hook, { stream }) {
  return hook.fetch("https://d.design/api/agent/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "ddesign/qwen3.8-flash", messages: [{ role: "user", content: "hi" }], stream }),
  })
}

test("分类：POINT_INSUFFICIENT_BALANCE → 402 + credit exhausted", () => {
  const classified = classifyUpstreamFailure({
    code: "POINT_INSUFFICIENT_BALANCE",
    message: "堆豆不足，请充值后再试",
    status: 429,
  })
  assert.equal(classified.kind, "quota")
  assert.equal(classified.status, 402, "欠费必须 402：429 会被宿主按额度锁 30 分钟，充值后仍不能用")
  assert.equal(classified.credit, true)
})

test("信封：{type:'error', errorCode, content} 被认出，正文取 content", async () => {
  const response = upstreamErrorFromText(BALANCE_FRAME)
  assert.ok(response, "这帧必须被认出，不能回落成空回复")
  assert.equal(response.status, 402)
  const body = await response.json()
  assert.equal(body.error.credit, "exhausted")
  assert.match(body.error.message, /堆豆不足/)
  assert.doesNotMatch(body.error.message, /空回复/)
})

test("信封：没有可判码的 error 帧也报上游错误，不回落成空回复", async () => {
  const text = 'event: error\ndata: {"type":"error","content":"404 Not Found from POST https://adic.d.design/open/api/agent/v1/completions"}\n\n'
  const response = upstreamErrorFromText(text)
  assert.ok(response)
  assert.equal(response.status, 502)
  const body = await response.json()
  assert.match(body.error.message, /404 Not Found/)
  assert.doesNotMatch(body.error.message, /空回复/)
})

test("信封：非额度类 error 帧不许误打成欠费", async () => {
  const text = 'event: error\ndata: {"type":"error","errorCode":"AGENT_INTERNAL_ERROR","content":"上游内部错误"}\n\n'
  const response = upstreamErrorFromText(text)
  assert.ok(response)
  assert.equal(response.status, 502)
  assert.equal((await response.json()).error.credit, undefined, "普通上游故障不能带 credit，否则账号会被判欠费")
})

test("信封：经济档选模帧仍归 400（别被新信封规则带偏成 402）", async () => {
  const text = 'event: error\ndata: {"type":"error","errorCode":"CHAT_MODEL_NOT_ALLOWED","content":"此接口由服务端选模，请移除 model 和 modelId 参数"}\n\n'
  const response = upstreamErrorFromText(text)
  assert.ok(response)
  assert.equal(response.status, 400)
  assert.equal((await response.json()).error.credit, undefined)
})

test("信封：正常内容帧不被当错误吞掉", () => {
  assert.equal(upstreamErrorFromText('data: {"choices":[{"index":0,"delta":{"content":"你好"}}]}'), null)
  assert.equal(upstreamErrorFromText('event: meta\ndata: {"traceId":"t","choices":[]}'), null)
})

test("loader 非流式：余额不足回 402，不再 502 空回复", async () => {
  const plugin = await DDesignPlugin()
  const stub = stubUpstream(() => sseResponse(BALANCE_FRAME))
  try {
    const response = await ask(await plugin.auth.loader(getAuth), { stream: false })
    assert.equal(response.status, 402)
    const body = await response.json()
    assert.equal(body.error.credit, "exhausted")
    assert.match(body.error.message, /堆豆不足/)
  } finally {
    stub.restore()
  }
})

test("loader 流式：余额不足回 402，不再 502 空回复", async () => {
  const plugin = await DDesignPlugin()
  const stub = stubUpstream(() => sseResponse(BALANCE_FRAME))
  try {
    const response = await ask(await plugin.auth.loader(getAuth), { stream: true })
    assert.equal(response.status, 402)
    const body = await response.json()
    assert.equal(body.error.credit, "exhausted")
    assert.doesNotMatch(body.error.message, /空回复/)
  } finally {
    stub.restore()
  }
})
