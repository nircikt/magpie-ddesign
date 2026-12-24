// 渠道经济档（服务端选模）行为回归：
// 2026-12-25 上游把网页 Cookie 渠道改成「服务端选模」，带 model/modelId 直接回
// HTTP 200 + event:error + CHAT_MODEL_NOT_ALLOWED。插件必须剥掉 model 重发，
// 不能当 502 上抛；同账号第二次起直接不带 model。
import assert from "node:assert/strict"
import test from "node:test"

import { DDesignPlugin } from "../index.mjs"
import { resetChannelEconomy } from "../src/auth.mjs"

const authOf = (cookie) => async () => ({ metadata: { cookie, csrf: "csrf-economy" } })

const ECONOMY_FRAME = 'event:error\ndata:{"success":false,"errorCode":"CHAT_MODEL_NOT_ALLOWED","message":"此接口由服务端选模，请移除 model 和 modelId 参数","error":"此接口由服务端选模，请移除 model 和 modelId 参数","type":"error","content":"此接口由服务端选模，请移除 model 和 modelId 参数"}\n\n'
const OK_FRAME = 'event:meta\ndata:{"traceId":"t"}\n\ndata:{"model":"qwen3.8-max","id":"c1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":"你好"},"finish_reason":null}]}\n\ndata:{"id":"c1","object":"chat.completion.chunk","model":"qwen3.8-max","choices":[{"index":0,"delta":{"content":""},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}\n\ndata: [DONE]\n\n'

const sseResponse = (body) => new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })

function stubUpstream(handler) {
  const real = globalThis.fetch
  const calls = []
  globalThis.fetch = async (input, init = {}) => {
    calls.push({ url: String(input), body: String(init.body ?? "") })
    return handler(calls.length, String(init.body ?? ""))
  }
  return {
    calls,
    restore() { globalThis.fetch = real },
  }
}

const hasModelField = (body) => {
  try {
    const json = JSON.parse(body || "{}")
    return Object.hasOwn(json, "model") || Object.hasOwn(json, "modelId")
  } catch { return false }
}

async function ask(hook, { model = "ddesign/qwen4-max", stream = false } = {}) {
  return hook.fetch("https://d.design/api/agent/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model, messages: [{ role: "user", content: "hi" }], stream }),
  })
}

test("非流式：带 model 被 CHAT_MODEL_NOT_ALLOWED 拒绝 → 剥 model 重发成功", async () => {
  resetChannelEconomy()
  const plugin = await DDesignPlugin()
  const stub = stubUpstream((n, body) => (hasModelField(body) ? sseResponse(ECONOMY_FRAME) : sseResponse(OK_FRAME)))
  try {
    const response = await ask(await plugin.auth.loader(authOf("sid=economy-a")))
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.equal(body.model, "qwen3.8-max", "响应必须如实给出服务端实际选用的模型")
    assert.equal(body.choices[0].message.content, "你好")
    assert.equal(response.headers.get("x-ddesign-model-source"), "server")
    assert.equal(stub.calls.length, 2, "期望一次被拒 + 一次剥 model 重发")
    assert.equal(hasModelField(stub.calls[0].body), true, "首次仍按用户选择带 model")
    assert.equal(hasModelField(stub.calls[1].body), false, "重发必须移除 model/modelId")
  } finally {
    stub.restore()
  }
})

test("同账号第二次请求直接不带 model（记忆生效，不再白撞一次）", async () => {
  resetChannelEconomy()
  const plugin = await DDesignPlugin()
  const auth = authOf("sid=economy-b")
  const first = stubUpstream((n, body) => (hasModelField(body) ? sseResponse(ECONOMY_FRAME) : sseResponse(OK_FRAME)))
  try {
    await ask(await plugin.auth.loader(auth))
  } finally {
    first.restore()
  }
  const second = stubUpstream(() => sseResponse(OK_FRAME))
  try {
    const response = await ask(await plugin.auth.loader(auth))
    assert.equal(response.status, 200)
    assert.equal(second.calls.length, 1)
    assert.equal(hasModelField(second.calls[0].body), false)
  } finally {
    second.restore()
  }
})

test("流式：经济档拒绝帧不能穿透成 502，重发后按上游模型名透传", async () => {
  resetChannelEconomy()
  const plugin = await DDesignPlugin()
  const stub = stubUpstream((n, body) => (hasModelField(body) ? sseResponse(ECONOMY_FRAME) : sseResponse(OK_FRAME)))
  try {
    const response = await ask(await plugin.auth.loader(authOf("sid=economy-c")), { stream: true })
    assert.equal(response.status, 200)
    assert.match(String(response.headers.get("content-type")), /text\/event-stream/i)
    const text = await response.text()
    assert.ok(text.includes('"model":"qwen3.8-max"'), `流里应带服务端模型名，实得：${text.slice(0, 200)}`)
    assert.ok(text.includes("你好"))
    assert.equal(stub.calls.length, 2)
    assert.equal(hasModelField(stub.calls[1].body), false)
  } finally {
    stub.restore()
  }
})

test("非经济档的普通上游错误仍按原语义报错（不误伤）", async () => {
  resetChannelEconomy()
  const plugin = await DDesignPlugin()
  const stub = stubUpstream(() => new Response(JSON.stringify({ success: false, code: "500", message: "上游炸了" }), { status: 200, headers: { "content-type": "application/json" } }))
  try {
    const response = await ask(await plugin.auth.loader(authOf("sid=economy-d")))
    assert.ok(response.status >= 400, `期望 4xx/5xx，实得 ${response.status}`)
    assert.equal(stub.calls.length, 1, "非经济档错误不重发")
  } finally {
    stub.restore()
  }
})
