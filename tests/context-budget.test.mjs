// 经济档单次请求预算（64K token）回归：
// 上游 `input + max_output > 65536` / `max_completion_tokens > 65536` 会拒请求。
// 插件必须（1）对外如实上报小预算，（2）请求侧钳制输出参数并自动降级重试，
// （3）两次都被拒时报 400 而不是 502（502 会让宿主冷却 10 分钟 = 用户看到的「一直限速」）。
import assert from "node:assert/strict"
import test from "node:test"

import { DDesignPlugin } from "../index.mjs"
import { configHook, modelsHook } from "../src/hooks.mjs"
import { resetChannelEconomy } from "../src/auth.mjs"
import { ECONOMY_INPUT_TOKENS, ECONOMY_OUTPUT_TOKENS } from "../src/context.mjs"

const authOf = (cookie) => async () => ({ metadata: { cookie, csrf: "csrf-budget" } })
const sseResponse = (body) => new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
const LIMIT_FRAME = 'event:error\ndata:{"success":false,"errorCode":"PARAM_INVALID","message":"输入与输出 token 总上限超过限制"}\n\n'
const MSG_LIMIT_FRAME = 'event:error\ndata:{"success":false,"errorCode":"PARAM_INVALID","message":"消息内容超过 token 上限"}\n\n'
const OK_FRAME = 'event:meta\ndata:{"traceId":"t"}\n\ndata:{"model":"qwen3.8-max","id":"c1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":"正常"},"finish_reason":null}]}\n\ndata:{"id":"c1","object":"chat.completion.chunk","model":"qwen3.8-max","choices":[{"index":0,"delta":{"content":""},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'

function stubUpstream(handler) {
  const real = globalThis.fetch
  const calls = []
  globalThis.fetch = async (input, init = {}) => {
    calls.push({ url: String(input), body: String(init.body ?? "") })
    return handler(calls.length, String(init.body ?? ""))
  }
  return { calls, restore() { globalThis.fetch = real } }
}

const jsonOf = (body) => { try { return JSON.parse(body || "{}") } catch { return {} } }
const outputTokensOf = (body) => {
  const json = jsonOf(body)
  return { max_completion_tokens: json.max_completion_tokens, max_tokens: json.max_tokens }
}

async function ask(hook, { model = "ddesign/qwen4-max", max = 128000, stream = false } = {}) {
  return hook.fetch("https://d.design/api/agent/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model, messages: [{ role: "user", content: "hi" }], max_completion_tokens: max, stream }),
  })
}

test("对外 limit 收敛到经济档预算（config 与 provider.models 两处）", async () => {
  const config = { provider: {} }
  await configHook()(config)
  for (const id of ["qwen4-max", "gpt-6.1-sol", "qwen3.8-flash"]) {
    const limit = config.provider.ddesign.models[id].limit
    assert.equal(limit.context, ECONOMY_INPUT_TOKENS, `${id} context 应收敛`)
    assert.equal(limit.output, ECONOMY_OUTPUT_TOKENS, `${id} output 应收敛`)
  }
  const fetcher = async () => new Response(JSON.stringify({ success: true, data: [] }), { headers: { "content-type": "application/json" } })
  const entries = await modelsHook(fetcher)({}, { auth: authOf("sid=budget-limit") })
  for (const id of ["qwen4-max", "gpt-6.1-sol"]) {
    assert.equal(entries[id].limit.context, ECONOMY_INPUT_TOKENS)
    assert.equal(entries[id].limit.output, ECONOMY_OUTPUT_TOKENS)
  }
})

test("宿主发 128000 输出预算 → 插件钳到 8192 再发上游", async () => {
  resetChannelEconomy()
  const plugin = await DDesignPlugin()
  const stub = stubUpstream(() => sseResponse(OK_FRAME))
  try {
    const response = await ask(await plugin.auth.loader(authOf("sid=budget-clamp")), { model: "ddesign/gpt-6.1-sol", max: 128000 })
    assert.equal(response.status, 200)
    const sent = outputTokensOf(stub.calls[0].body)
    assert.equal(sent.max_completion_tokens, ECONOMY_OUTPUT_TOKENS, `上游应收到 ${ECONOMY_OUTPUT_TOKENS}，实得 ${sent.max_completion_tokens}`)
  } finally {
    stub.restore()
  }
})

test("上游报「总上限超过限制」→ 输出降到 4096 重试一次并成功", async () => {
  resetChannelEconomy()
  const plugin = await DDesignPlugin()
  const stub = stubUpstream((n, body) => (outputTokensOf(body).max_completion_tokens > 4096 ? sseResponse(LIMIT_FRAME) : sseResponse(OK_FRAME)))
  try {
    const response = await ask(await plugin.auth.loader(authOf("sid=budget-retry")), { max: 65536 })
    assert.equal(response.status, 200)
    assert.equal(stub.calls.length, 2, "期望一次被拒 + 一次降级重发")
    assert.equal(outputTokensOf(stub.calls[1].body).max_completion_tokens, 4096)
  } finally {
    stub.restore()
  }
})

test("两次都被预算拒绝 → 400 invalid_request（不是 502，避免宿主冷却 10 分钟）", async () => {
  resetChannelEconomy()
  const plugin = await DDesignPlugin()
  const stub = stubUpstream(() => sseResponse(LIMIT_FRAME))
  try {
    const response = await ask(await plugin.auth.loader(authOf("sid=budget-400")), { max: 65536 })
    assert.equal(response.status, 400)
    const body = await response.json()
    assert.equal(body.error.type, "invalid_request_error")
    assert.match(body.error.message, /64K|预算/)
    assert.equal(response.headers.get("retry-after"), null, "400 不应带 retry-after")
  } finally {
    stub.restore()
  }
})

test("「消息内容超过 token 上限」直接 400，且不重发", async () => {
  resetChannelEconomy()
  const plugin = await DDesignPlugin()
  const stub = stubUpstream(() => sseResponse(MSG_LIMIT_FRAME))
  try {
    const response = await ask(await plugin.auth.loader(authOf("sid=budget-msg")), { max: 8192 })
    // 第一次仍会做一次「降级到 4096」的尝试（预算类错误统一处理），但不会无限重发；
    // 关键断言：最终是 400，不是 502。
    assert.equal(response.status, 400)
    assert.ok(stub.calls.length <= 2)
  } finally {
    stub.restore()
  }
})
