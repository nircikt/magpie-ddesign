// 第 9 组：行为层断言。之前的 67 条契约检查只验形状不跑行为，
// 所以「上游 500 被吞成 200 空回复」这类问题能全绿通过。这里打桩 fetch 真跑一遍。

import assert from "node:assert/strict"
import test from "node:test"

import { DDesignPlugin } from "../index.mjs"
import { aggregateChat, filterSseStream } from "../src/sse.mjs"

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
const jsonResponse = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

async function ask(hook, { model = "ddesign/qwen3.8-flash", stream = false } = {}) {
  return hook.fetch("https://d.design/api/agent/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model, messages: [{ role: "user", content: "hi" }], stream }),
  })
}

const CHAT_OK = { id: "c1", choices: [{ index: 0, message: { role: "assistant", content: "你好" }, finish_reason: "stop" }] }

test("上游 5xx 必须原样报错，不能被吞成 200 空回复", async () => {
  const plugin = await DDesignPlugin()
  const stub = stubUpstream(() => jsonResponse(500, { error: { message: "上游炸了" } }))
  try {
    const response = await ask(await plugin.auth.loader(getAuth))
    const body = await response.json()
    assert.ok(response.status >= 500 && response.status < 600, `期望 5xx，实得 ${response.status}`)
    assert.equal(body.error.type, "upstream_error")
  } finally {
    stub.restore()
  }
})

test("上游 403 给 403 并标 x-magpie-sign-in: kept（不是登录失效）", async () => {
  const plugin = await DDesignPlugin()
  const stub = stubUpstream(() => jsonResponse(403, { success: false, code: "403", message: "无权限" }))
  try {
    const response = await ask(await plugin.auth.loader(getAuth))
    assert.equal(response.status, 403)
    assert.equal(response.headers.get("x-magpie-sign-in"), "kept")
  } finally {
    stub.restore()
  }
})

test("上游 401 报 sign_in_required", async () => {
  const plugin = await DDesignPlugin()
  const stub = stubUpstream(() => jsonResponse(401, { success: false, message: "未登录" }))
  try {
    const response = await ask(await plugin.auth.loader(getAuth))
    assert.equal(response.status, 401)
    assert.equal((await response.json()).error.code, "sign_in_required")
  } finally {
    stub.restore()
  }
})

test("HTTP 200 信封里的业务错误不能算成功", async () => {
  const plugin = await DDesignPlugin()
  const stub = stubUpstream(() => jsonResponse(200, { code: 500, message: "额度不足" }))
  try {
    const response = await ask(await plugin.auth.loader(getAuth))
    assert.ok(response.status >= 400, `期望 4xx/5xx，实得 ${response.status}`)
  } finally {
    stub.restore()
  }
})

test("上游 200 空正文报错而不是空 chat.completion", async () => {
  const plugin = await DDesignPlugin()
  const stub = stubUpstream(() => new Response("", { status: 200, headers: { "content-type": "application/json" } }))
  try {
    const response = await ask(await plugin.auth.loader(getAuth))
    assert.ok(response.status >= 400, `期望 4xx/5xx，实得 ${response.status}`)
  } finally {
    stub.restore()
  }
})

test("上游 200 只有 meta SSE 也算空回复，给 502", async () => {
  const plugin = await DDesignPlugin()
  const stub = stubUpstream(() => sseResponse("event: meta\ndata: {}\n\n"))
  try {
    const response = await ask(await plugin.auth.loader(getAuth))
    assert.equal(response.status, 502)
  } finally {
    stub.restore()
  }
})

test("非流式：裸 JSON 被聚合成 chat.completion", async () => {
  const plugin = await DDesignPlugin()
  const stub = stubUpstream(() => jsonResponse(200, CHAT_OK))
  try {
    const response = await ask(await plugin.auth.loader(getAuth))
    const body = await response.json()
    assert.equal(response.status, 200)
    assert.equal(body.object, "chat.completion")
    assert.equal(body.choices[0].message.content, "你好")
  } finally {
    stub.restore()
  }
})

test("非流式：choices 全空内容报 502，不给空回复", async () => {
  const plugin = await DDesignPlugin()
  const stub = stubUpstream(() => jsonResponse(200, { id: "c1", choices: [{ index: 0, message: { role: "assistant", content: "" } }] }))
  try {
    const response = await ask(await plugin.auth.loader(getAuth))
    assert.equal(response.status, 502)
  } finally {
    stub.restore()
  }
})

test("流式：meta 事件被过滤，message 正文保留", async () => {
  const plugin = await DDesignPlugin()
  const body = [
    "event: meta",
    'data: {"traceId":"t-1"}',
    "",
    "event: message",
    'data: {"id":"c1","choices":[{"index":0,"delta":{"content":"你"}}]}',
    "",
    "data: [DONE]",
    "",
  ].join("\n")
  const stub = stubUpstream(() => sseResponse(body))
  try {
    const response = await ask(await plugin.auth.loader(getAuth), { stream: true })
    const text = await response.text()
    assert.equal(response.status, 200)
    assert.match(text, /"你"/)
    assert.ok(!text.includes("traceId"), "meta 事件没被过滤")
  } finally {
    stub.restore()
  }
})

test("流式：上游先吐错误帧时改成错误响应", async () => {
  const plugin = await DDesignPlugin()
  const stub = stubUpstream(() => sseResponse('event: error\ndata: {"code":429,"message":"额度不足"}\n\n'))
  try {
    const response = await ask(await plugin.auth.loader(getAuth), { stream: true })
    assert.equal(response.status, 429)
    assert.equal(response.headers.get("retry-after"), "60")
  } finally {
    stub.restore()
  }
})

test("未知模型直接 404，不打上游", async () => {
  const plugin = await DDesignPlugin()
  const stub = stubUpstream(() => jsonResponse(200, CHAT_OK))
  try {
    const response = await ask(await plugin.auth.loader(getAuth), { model: "ddesign/根本不存在" })
    assert.equal(response.status, 404)
    assert.equal(response.headers.get("x-magpie-sign-in"), "kept")
    assert.equal(stub.calls.length, 0)
  } finally {
    stub.restore()
  }
})

test("checkinHook 没真发豆时回报 ineligible，不虚报 done", async () => {
  const plugin = await DDesignPlugin()
  let finishCalls = 0
  const stub = stubUpstream((url) => {
    if (url.includes("queryPointTaskNew")) {
      return jsonResponse(200, { success: true, data: [{ code: "EVERYDAY_LOGIN", name: "每日登录", taskType: "EVERYDAY", rewardCount: 80, state: "UNFINISHED" }] })
    }
    if (url.includes("finishTask")) {
      finishCalls++
      return jsonResponse(200, { success: true, data: { givePoint: false, pointCount: 80 } })
    }
    return jsonResponse(404, { success: false, message: "unexpected" })
  })
  try {
    const result = await plugin.auth.checkin(getAuth)
    assert.equal(result.outcome, "ineligible")
    assert.equal(finishCalls, 1)
  } finally {
    stub.restore()
  }
})

test("action 支持 checkin / quota 别名（宿主可能按固定 id 调）", async () => {
  const plugin = await DDesignPlugin()
  const stub = stubUpstream((url) => {
    if (url.includes("queryPointTaskNew")) {
      return jsonResponse(200, { success: true, data: [{ code: "EVERYDAY_LOGIN", name: "每日登录", taskType: "EVERYDAY", rewardCount: 80, state: "UNFINISHED" }] })
    }
    if (url.includes("finishTask")) return jsonResponse(200, { success: true, data: { givePoint: true, pointCount: 80 } })
    if (url.includes("getPoint")) return jsonResponse(200, { success: true, data: { amount: 100, teamId: "" } })
    if (url.includes("getExpiring")) return jsonResponse(200, { success: true, data: { pointCount: null, coinCount: null } })
    return jsonResponse(404, { success: false, message: "unexpected" })
  })
  try {
    const action = await plugin.auth.action(getAuth, {}, { id: "checkin" })
    assert.match(action.message, /80/)
    const quota = await plugin.auth.action(getAuth, {}, { id: "quota" })
    assert.match(quota.message, /100/)
  } finally {
    stub.restore()
  }
})

test("fillSseStream 丢 meta 但保留 error 事件（黑名单而不是白名单）", async () => {
  const stream = new Response('event: meta\ndata: {"traceId":"t"}\n\nevent: error\ndata: {"error":{"message":"boom"}}\n\n', {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  }).body
  const text = await new Response(filterSseStream(stream)).text()
  assert.match(text, /boom/)
  assert.ok(!text.includes("traceId"))
})

test("aggregateChat 把分片的 tool_calls 拼起来", () => {
  const chunks = [
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "do_", arguments: '{"a"' } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { name: "it", arguments: ":1}" } }] } }] },
  ]
  const out = aggregateChat(chunks, { model: "m" })
  const call = out.choices[0].message.tool_calls[0]
  assert.equal(call.id, "call_1")
  assert.equal(call.function.name, "do_it")
  assert.equal(call.function.arguments, '{"a":1}')
})
