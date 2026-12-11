// 第 9 组：行为层断言。之前的 67 条契约检查只验形状不跑行为，
// 所以「上游 500 被吞成 200 空回复」这类问题能全绿通过。这里打桩 fetch 真跑一遍。

import assert from "node:assert/strict"
import test from "node:test"

import { DDesignPlugin } from "../index.mjs"
import { isEmptyReply, modelKnown, parseMediaRequest, readWithIdle, refSourcesOf, upstreamErrorFromText } from "../src/auth.mjs"
import { bytesOf } from "../src/asset.mjs"
import { checkVideoInput } from "../src/media.mjs"
import { apiIdOf } from "../src/models.mjs"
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

async function askMedia(hook, path, body) {
  return hook.fetch(`https://d.design/api/v1${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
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

test("HTTP 200 信封里的字符串模型码要报 404，不能降级成 502", async () => {
  const plugin = await DDesignPlugin()
  const stub = stubUpstream(() => jsonResponse(200, { success: false, code: "CE-011", message: "模型无权限" }))
  try {
    const response = await ask(await plugin.auth.loader(getAuth))
    assert.equal(response.status, 404)
    const body = await response.json()
    assert.equal(body.error.type, "model_not_found")
  } finally {
    stub.restore()
  }
})

test("stream:true 但上游回 JSON 时，空回复也要报 502", async () => {
  const plugin = await DDesignPlugin()
  const stub = stubUpstream(() => jsonResponse(200, { id: "c1", choices: [{ index: 0, message: { role: "assistant", content: "" }, finish_reason: "stop" }] }))
  try {
    const response = await ask(await plugin.auth.loader(getAuth), { stream: true })
    assert.equal(response.status, 502)
    assert.match((await response.json()).error.message, /空回复/)
  } finally {
    stub.restore()
  }
})

test("stream:true 但上游回 JSON 时，tool_calls 不能丢", async () => {
  const plugin = await DDesignPlugin()
  const stub = stubUpstream(() => jsonResponse(200, {
    id: "c1",
    choices: [{
      index: 0,
      message: { role: "assistant", content: "", tool_calls: [{ id: "call_1", type: "function", function: { name: "do_it", arguments: "{\"a\":1}" } }] },
      finish_reason: "tool_calls",
    }],
  }))
  try {
    const response = await ask(await plugin.auth.loader(getAuth), { stream: true })
    const text = await response.text()
    const data = text.split(/\r?\n/).find((line) => line.startsWith("data: {"))
    const chunk = JSON.parse(data.slice(5).trim())
    assert.equal(chunk.choices[0].delta.tool_calls[0].function.name, "do_it")
    assert.equal(chunk.choices[0].finish_reason, "tool_calls")
  } finally {
    stub.restore()
  }
})

test("stream:true 上游回裸 JSON 且 n>1：SSE 兜底不丢其余 choice（audit-111 P3-1）", async () => {
  const plugin = await DDesignPlugin()
  const stub = stubUpstream(() => jsonResponse(200, {
    id: "c1",
    choices: [
      { index: 0, message: { role: "assistant", content: "A" }, finish_reason: "stop" },
      { index: 1, message: { role: "assistant", content: "B" }, finish_reason: "stop" },
    ],
  }))
  try {
    const response = await ask(await plugin.auth.loader(getAuth), { stream: true, n: 2 })
    const text = await response.text()
    const data = text.split(/\r?\n/).find((line) => line.startsWith("data: {"))
    const chunk = JSON.parse(data.slice(5).trim())
    assert.equal(chunk.choices.length, 2)
    assert.equal(chunk.choices[0].delta.content, "A")
    assert.equal(chunk.choices[1].delta.content, "B")
    assert.equal(chunk.choices[1].index, 1)
  } finally {
    stub.restore()
  }
})

test("图片 prompt 超长时先校验，不把参考图传到站点", async () => {
  const plugin = await DDesignPlugin()
  const stub = stubUpstream(() => jsonResponse(200, { success: true, data: {} }))
  try {
    const response = await askMedia(await plugin.auth.loader(getAuth), "/images/generations", {
      model: "ddesign/标准图片模型 (I2I)",
      prompt: "长".repeat(2001),
      image: ["https://cdn.example/cat.png"],
    })
    assert.equal(response.status, 400)
    assert.equal(stub.calls.length, 0)
  } finally {
    stub.restore()
  }
})

test("视频参考超限时先校验，不把素材传到站点", async () => {
  const plugin = await DDesignPlugin()
  const stub = stubUpstream(() => jsonResponse(200, { success: true, data: {} }))
  try {
    const response = await askMedia(await plugin.auth.loader(getAuth), "/videos/generations", {
      model: "ddesign/可灵3.0 Omni (V2V)",
      prompt: "猫",
      video: ["https://cdn.example/a.mp4", "https://cdn.example/b.mp4"],
    })
    assert.equal(response.status, 400)
    assert.equal(stub.calls.length, 0)
  } finally {
    stub.restore()
  }
})

test("刷新/签到动作成功后要让用量缓存失效，卡片不再显示旧余额", async () => {
  const plugin = await DDesignPlugin()
  const auth = async () => ({ metadata: { cookie: "sid=cache-test", csrf: "csrf" } })
  let balance = 100
  const stub = stubUpstream((url) => {
    if (url.includes("/api/point/getPoint")) {
      return jsonResponse(200, { success: true, data: { amount: balance, userId: "u", teamId: "DUIYOU" } })
    }
    return jsonResponse(200, { success: true, data: {} })
  })
  try {
    const first = await plugin.auth.usage(auth)
    assert.equal(first.windows[0].balance, 100)
    balance = 200
    const cached = await plugin.auth.usage(auth)
    assert.equal(cached.windows[0].balance, 100)
    await plugin.auth.action(auth, "ddesign", { id: "refresh" })
    const fresh = await plugin.auth.usage(auth)
    assert.equal(fresh.windows[0].balance, 200)
  } finally {
    stub.restore()
  }
})

const PNG_BYTES = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="), (c) => c.charCodeAt(0))

function stubMediaUpload() {
  return stubUpstream((url) => {
    if (url.startsWith("https://cdn.example")) {
      return new Response(PNG_BYTES, { status: 200, headers: { "content-type": "image/png" } })
    }
    return jsonResponse(200, { success: false, message: "probe-stop" })
  })
}

test("V2V 模型的 image 是参考图，不是首帧：不能 400 UNSUPPORTED_FIRST_FRAME", async () => {
  const plugin = await DDesignPlugin()
  const stub = stubMediaUpload()
  try {
    const response = await askMedia(await plugin.auth.loader(getAuth), "/videos/generations", {
      model: "ddesign/Wan3.0 (V2V)",
      prompt: "猫",
      image: ["https://cdn.example/ref.png"],
    })
    assert.notEqual(response.status, 400)
    assert.ok(stub.calls.some((call) => call.url.includes("assetCreate")), "参考图应进入上传链路")
  } finally {
    stub.restore()
  }
})

test("V2V 模型显式 first_frame_image 仍按不支持拒绝，且不上传素材", async () => {
  const plugin = await DDesignPlugin()
  const stub = stubMediaUpload()
  try {
    const response = await askMedia(await plugin.auth.loader(getAuth), "/videos/generations", {
      model: "ddesign/Wan3.0 (V2V)",
      prompt: "猫",
      first_frame_image: "https://cdn.example/ref.png",
    })
    assert.equal(response.status, 400)
    assert.equal((await response.json()).error.code, "UNSUPPORTED_FIRST_FRAME")
    assert.equal(stub.calls.length, 0)
  } finally {
    stub.restore()
  }
})

test("I2V（firstFrame:true）的 image 仍当首帧，进入上传链路", async () => {
  const plugin = await DDesignPlugin()
  const stub = stubMediaUpload()
  try {
    const response = await askMedia(await plugin.auth.loader(getAuth), "/videos/generations", {
      model: "ddesign/Wan3.0 (I2V)",
      prompt: "猫",
      image: ["https://cdn.example/ref.png"],
    })
    assert.notEqual(response.status, 400)
    assert.ok(stub.calls.some((call) => call.url.includes("assetCreate")))
  } finally {
    stub.restore()
  }
})

test("数字字符串 429 是限流不是欠费：不改写余额文案", async () => {
  const plugin = await DDesignPlugin()
  const stub = stubUpstream(() => jsonResponse(200, { code: "429", message: "请求过于频繁" }))
  try {
    const response = await ask(await plugin.auth.loader(getAuth))
    assert.equal(response.status, 429)
    const body = await response.json()
    assert.doesNotMatch(body.error.message, /余额不足/)
    assert.equal(body.error.credit, undefined)
  } finally {
    stub.restore()
  }
})

test("流式空闲看门狗：上游挂死不再永远等下去", async () => {
  let cancelled = false
  const deadReader = {
    read: () => new Promise(() => {}),
    cancel: async () => { cancelled = true },
  }
  const started = Date.now()
  await assert.rejects(readWithIdle(deadReader, 50), /空闲超时/)
  assert.ok(Date.now() - started < 1000)
  assert.equal(cancelled, true)
  const liveReader = { read: async () => ({ done: true, value: undefined }), cancel: async () => {} }
  assert.deepEqual(await readWithIdle(liveReader, 50), { done: true, value: undefined })
})

test("外部 CDN 401 是素材问题：不能把整个堆友账号打成登录失效", async () => {
  const plugin = await DDesignPlugin()
  const stub = stubUpstream((url) => {
    if (url.startsWith("https://cdn.example")) return new Response("denied", { status: 401 })
    return jsonResponse(200, { success: false, message: "probe-stop" })
  })
  try {
    const response = await askMedia(await plugin.auth.loader(getAuth), "/images/generations", {
      model: "ddesign/标准图片模型 (I2I)",
      prompt: "猫",
      image: ["https://cdn.example/ref.png"],
    })
    assert.equal(response.status, 502)
    assert.equal(response.headers.get("x-magpie-sign-in"), "kept")
    assert.equal((await response.json()).error.code, "MEDIA_FETCH_FAILED")
  } finally {
    stub.restore()
  }
})

test("{url} 对象参考图：I2V 单张首帧不误判超限，V2V 对象参考不报 EMPTY_MEDIA", async () => {
  const plugin = await DDesignPlugin()
  const stub = stubMediaUpload()
  try {
    const i2v = await askMedia(await plugin.auth.loader(getAuth), "/videos/generations", {
      model: "ddesign/Wan2.6 (I2V)",
      prompt: "猫",
      image: [{ url: "https://cdn.example/first.png" }],
    })
    assert.notEqual(i2v.status, 400, `I2V 单张首帧应进上传链路，实得 ${i2v.status}`)
    const v2v = await askMedia(await plugin.auth.loader(getAuth), "/videos/generations", {
      model: "ddesign/Wan3.0 (V2V)",
      prompt: "猫",
      image: [{ url: "https://cdn.example/ref.png" }],
    })
    assert.notEqual(v2v.status, 400, `V2V 对象参考应进上传链路，实得 ${v2v.status}`)
    assert.ok(stub.calls.filter((call) => call.url.includes("assetCreate")).length >= 2)
  } finally {
    stub.restore()
  }
})

test("全角 n/ratio 经 handler NFKC 归一：picNum=2、ratio=9_16 不再静默降级（audit-133）", async () => {
  const plugin = await DDesignPlugin()
  let created = null
  const stub = stubUpstream((url, init) => {
    if (url.includes("/aigc/records/integrateGenerate")) {
      created = JSON.parse(init.body)
      return jsonResponse(200, { success: true, data: { publicId: "p1" } })
    }
    if (url.includes("/aigc/records/detail")) {
      return jsonResponse(200, { success: true, data: { state: "FINISHED", worksItems: [{ fileId: "f1" }] } })
    }
    if (url.includes("/aigc/model/listIntegrateModel")) {
      return jsonResponse(200, { success: true, data: [] })
    }
    return jsonResponse(200, { success: false, message: "probe-stop" })
  })
  try {
    const response = await askMedia(await plugin.auth.loader(getAuth), "/images/generations", {
      model: "ddesign/Qwen-Image 2.0 (I2I)",
      prompt: "猫",
      n: "２",
      ratio: "９：１６",
    })
    assert.equal(response.status, 200)
    assert.equal(created.picNum, 2, "全角 n=２ 应归一成 2 张，而非 Number(２)=NaN→1")
    assert.equal(created.ratio, "9_16", "全角竖屏 ９：１６ 应归一成 9_16，而非反向 16_9")
  } finally {
    stub.restore()
  }
})

test("空串 ratio/clarity 视为未提供：图片默认 1_1/1K、视频默认 16_9/720P，不静默降级（audit-141 P3-2）", async () => {
  const plugin = await DDesignPlugin()
  let img = null
  let vid = null
  const stub = stubUpstream((url, init) => {
    if (url.includes("/aigc/records/integrateGenerateVideo")) { vid = JSON.parse(init.body); return jsonResponse(200, { success: true, data: { publicId: "v1" } }) }
    if (url.includes("/aigc/records/integrateGenerate")) { img = JSON.parse(init.body); return jsonResponse(200, { success: true, data: { publicId: "p1" } }) }
    if (url.includes("/aigc/records/detail")) return jsonResponse(200, { success: true, data: { state: "FINISHED", worksItems: [{ fileId: "f1" }] } })
    if (url.includes("/aigc/model/listIntegrateModel")) return jsonResponse(200, { success: true, data: [] })
    return jsonResponse(200, { success: false, message: "probe-stop" })
  })
  try {
    const r1 = await askMedia(await plugin.auth.loader(getAuth), "/images/generations", { model: "ddesign/Qwen-Image 2.0 (I2I)", prompt: "猫", ratio: "", clarity: "" })
    assert.equal(r1.status, 200)
    assert.equal(img.ratio, "1_1", "空串 ratio 应落图片默认 1_1，而非 list[0]=16_9")
    assert.equal(img.clarity, "1K", "空串 clarity 应落图片默认 1K")
    const r2 = await askMedia(await plugin.auth.loader(getAuth), "/videos/generations", { model: "ddesign/Seedance 2.5 (I2V)", prompt: "猫", ratio: "", clarity: "" })
    assert.equal(r2.status, 200)
    assert.equal(vid.ratio, "16_9", "空串 ratio 应落视频默认 16_9")
    assert.equal(vid.clarity, "720P", "空串 clarity 应落视频默认 720P，而非 list[0]=480P")
  } finally {
    stub.restore()
  }
})

test("流式空回复/meta-only → 502，不给宿主 200 空流假成功（audit-141 P3-3）", async () => {
  const plugin = await DDesignPlugin()
  for (const body of ["", "event:meta\ndata: {\"traceId\":\"x\"}\n\n"]) {
    const stub = stubUpstream(() => sseResponse(body))
    try {
      const response = await ask(await plugin.auth.loader(getAuth), { stream: true })
      assert.equal(response.status, 502, `空流/meta-only 应 502，实得 ${response.status}`)
      assert.match((await response.json()).error.message, /空回复/)
    } finally {
      stub.restore()
    }
  }
})

test("流式有内容仍 200 透传：空回复检测不误伤正常流（audit-141 P3-3）", async () => {
  const plugin = await DDesignPlugin()
  const stub = stubUpstream(() => sseResponse("event:meta\ndata: {\"traceId\":\"x\"}\n\ndata: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"你好\"}}]}\n\ndata: [DONE]\n\n"))
  try {
    const response = await ask(await plugin.auth.loader(getAuth), { stream: true })
    assert.equal(response.status, 200)
    const text = await response.text()
    assert.match(text, /你好/, "正常内容须透传")
    assert.ok(!text.includes("traceId"), "meta 事件须被过滤")
  } finally {
    stub.restore()
  }
})

test("流式错误帧+内容帧同块：错误优先于内容，不给 200 假成功（audit-143 P2-1）", async () => {
  const plugin = await DDesignPlugin()
  const err = "event: error\ndata: {\"code\":\"CE-011\",\"message\":\"model denied\"}\n\n"
  const content = "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"hello\"}}]}\n\n"
  for (const payload of [err + content, content + err]) {
    const stub = stubUpstream(() => sseResponse(payload))
    try {
      const response = await ask(await plugin.auth.loader(getAuth), { stream: true })
      assert.equal(response.status, 404, "CE-011 错误帧须优先于内容判据，流式与非流式同口径（404）")
      assert.equal((await response.json()).error.type, "model_not_found")
    } finally {
      stub.restore()
    }
  }
})

test("stream:true 上游异常回裸 JSON（SSE content-type）须包成规范 SSE，不给假流（audit-145 P3-8）", async () => {
  const plugin = await DDesignPlugin()
  const bare = JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: "你好" } }], model: "qwen3.8-flash" })
  const stub = stubUpstream(() => sseResponse(bare))
  try {
    const response = await ask(await plugin.auth.loader(getAuth), { stream: true })
    assert.equal(response.status, 200)
    const text = await response.text()
    assert.match(text, /^data:/m, "裸 JSON 须包成 SSE data 帧，宿主才能解析")
    assert.match(text, /你好/, "内容须保留")
    assert.match(text, /\[DONE\]/, "须有终止帧")
  } finally {
    stub.restore()
  }
})

test("带空格首帧去重：refImageMax=0 的 I2V 模型不把合法首帧算成额外参考而假 400（audit-133 P2-2）", async () => {
  const plugin = await DDesignPlugin()
  const stub = stubMediaUpload()
  try {
    const response = await askMedia(await plugin.auth.loader(getAuth), "/videos/generations", {
      model: "ddesign/HappyWan (I2V) · 免费2次",
      prompt: "猫",
      image: ["  https://cdn.example/first.png  "],
    })
    const body = response.status >= 400 ? await response.json().catch(() => ({})) : {}
    assert.notEqual(body?.error?.code, "TOO_MANY_REFERENCES", "去重键须一致：带空格首帧不能被算成额外参考")
    assert.notEqual(response.status, 400, `单张首帧应进上传链路，实得 ${response.status}`)
    assert.ok(stub.calls.some((call) => call.url.includes("assetCreate")), "首帧应进入上传链路")
  } finally {
    stub.restore()
  }
})

test("用量缓存按全 cookie 指纹：尾 32 字符相同的两个账号不串余额", async () => {
  const plugin = await DDesignPlugin()
  const stub = stubUpstream((url, init) => {
    if (url.includes("getPoint")) {
      const cookie = String(init?.headers?.cookie ?? "")
      return jsonResponse(200, { success: true, data: { amount: cookie.includes("uid=1") ? 100 : 999, teamId: "" } })
    }
    return jsonResponse(200, { success: true, data: null })
  })
  try {
    const shared = "S".repeat(32)
    const a = await plugin.auth.usage(async () => ({ metadata: { cookie: `uid=1; sid=${shared}` } }))
    const b = await plugin.auth.usage(async () => ({ metadata: { cookie: `uid=2; sid=${shared}` } }))
    assert.equal(a.windows[0].balance, 100)
    assert.equal(b.windows[0].balance, 999)
  } finally {
    stub.restore()
  }
})

test("chat 路径额度耗尽也打 credit 标记（与 errorResponse 同形状）", async () => {
  const plugin = await DDesignPlugin()
  const stub = stubUpstream(() => jsonResponse(200, { success: false, code: "POINT_NOT_ENOUGH", message: "堆豆不足" }))
  try {
    const response = await ask(await plugin.auth.loader(getAuth))
    assert.equal(response.status, 429)
    const body = await response.json()
    assert.match(body.error.message, /余额不足/)
    assert.equal(body.error.credit, "exhausted")
  } finally {
    stub.restore()
  }
})

test("数组错误信封逐个认：CE-011 映射 404，不再当空回复 502", async () => {
  const response = upstreamErrorFromText('[{"code":"CE-011","message":"没有权限"}]')
  assert.ok(response)
  assert.equal(response.status, 404)
  assert.equal((await response.json()).error.type, "model_not_found")
})

test("纯思维链回复不算空回复", () => {
  assert.equal(isEmptyReply([{ choices: [{ delta: { reasoning_content: "在想" } }] }]), false)
  assert.equal(isEmptyReply([{ choices: [{ delta: { content: "  " } }] }]), true)
})

test("参考图下载有自己的超时：CDN 挂死不拖死生成请求", async () => {
  const real = globalThis.fetch
  // 桩必须响应 abort（真实 fetch 会）：signal 触发时以 reason 拒绝
  globalThis.fetch = (url, init) => new Promise((resolve, reject) => {
    const signal = init?.signal
    if (signal?.aborted) return reject(signal.reason)
    signal?.addEventListener("abort", () => reject(signal.reason), { once: true })
  })
  try {
    const started = Date.now()
    await assert.rejects(bytesOf("https://cdn.example/slow.png", { timeoutMs: 50 }), (error) => error.code === "TIMEOUT")
    assert.ok(Date.now() - started < 1000)
  } finally {
    globalThis.fetch = real
  }
})

test("V2V 只传尾帧报 UNSUPPORTED_LAST_FRAME，不再引导补首帧", () => {
  assert.throws(
    () => checkVideoInput({ apiId: "", model: "ddesign/Wan3.0 (V2V)", prompt: "猫", hasLastFrame: true }),
    (error) => error.code === "UNSUPPORTED_LAST_FRAME",
  )
})

test("工厂接宿主注入的 options.fetch：注入出口被真实使用", async () => {
  const injected = []
  const plugin = await DDesignPlugin({}, {
    fetch: async (input, init = {}) => {
      injected.push({ url: String(input), init })
      return jsonResponse(200, CHAT_OK)
    },
  })
  const response = await ask(await plugin.auth.loader(getAuth))
  assert.equal(response.status, 200)
  assert.ok(injected.length >= 1, "请求必须走宿主注入的 fetch 出口")
  assert.equal((await response.json()).choices[0].message.content, "你好")
})

test("fetch 注入是实例级：两个实例互不覆盖，无注入实例不复位已注入实例", async () => {
  const callsA = []
  const callsB = []
  const pluginA = await DDesignPlugin({}, { fetch: async (input, init = {}) => { callsA.push(String(input)); return jsonResponse(200, CHAT_OK) } })
  const pluginB = await DDesignPlugin({}, { fetch: async (input, init = {}) => { callsB.push(String(input)); return jsonResponse(200, CHAT_OK) } })
  const pluginPlain = await DDesignPlugin()
  const loaderA = await pluginA.auth.loader(getAuth)
  const loaderB = await pluginB.auth.loader(getAuth)
  const loaderPlain = await pluginPlain.auth.loader(getAuth)
  const stub = stubUpstream(async () => jsonResponse(200, CHAT_OK))
  try {
    await ask(loaderA)
    await ask(loaderB)
    await ask(loaderPlain)
  } finally {
    stub.restore()
  }
  assert.equal(callsA.length, 1, "A 的请求必须走 A 的注入出口")
  assert.equal(callsB.length, 1, "B 的请求必须走 B 的注入出口")
})

test("透传路径（/models）也带 cookie 与 csrf，不再按匿名透传", async () => {
  const plugin = await DDesignPlugin()
  const hook = await plugin.auth.loader(getAuth)
  const stub = stubUpstream(async () => jsonResponse(200, { data: [] }))
  try {
    const response = await hook.fetch("https://d.design/api/agent/v1/models", { method: "GET" })
    assert.equal(response.status, 200)
    const headers = new Headers(stub.calls[0].init.headers)
    assert.ok(headers.get("cookie"), "透传必须带 cookie")
    assert.equal(headers.get("authorization"), null)
  } finally {
    stub.restore()
  }
})

test("refSourcesOf 跨字段去重：同一张图双写 image+image_url 只算一张（audit-109 P2-3）", () => {
  const url = "https://cdn.example.com/a.png"
  const refs = refSourcesOf({ image: url, image_url: url })
  assert.deepEqual(refs.images, [url], "同 URL 双写必须去重，否则上限 1 的模型假 400")
  const multi = refSourcesOf({ image: url, image_url: "https://cdn.example.com/b.png", images: [url, "https://cdn.example.com/b.png", "https://cdn.example.com/c.png"] })
  assert.deepEqual(multi.images, [url, "https://cdn.example.com/b.png", "https://cdn.example.com/c.png"], "去重要保序")
  const objForm = refSourcesOf({ image: { url }, image_url: url })
  assert.deepEqual(objForm.images, [url], "{url} 对象与字符串同 URL 也要去重")
  const videos = refSourcesOf({ reference_videos: "https://cdn.example.com/v.mp4", video: "https://cdn.example.com/v.mp4" })
  assert.deepEqual(videos.videos, ["https://cdn.example.com/v.mp4"])
  const bytes = Buffer.from([1, 2, 3, 4])
  const bufRefs = refSourcesOf({ image: bytes, image_url: Buffer.from([1, 2, 3, 4]), images: Buffer.from([9, 9]) })
  assert.equal(bufRefs.images.length, 2, "同字节二进制双写去重，不同字节保留（第七轮）")
  // 数组内 ""/null 垃圾元素与 uploadAssets 同口径过滤，不触发假 TOO_MANY_REFERENCES（audit-123 P3-3）
  const junk = refSourcesOf({ images: ["https://cdn.example.com/a.png", "", null], image: "https://cdn.example.com/a.png" })
  assert.deepEqual(junk.images, ["https://cdn.example.com/a.png"], "垃圾元素不得计数")
  const junkVideo = refSourcesOf({ reference_videos: ["https://cdn.example.com/v.mp4", "", null] })
  assert.deepEqual(junkVideo.videos, ["https://cdn.example.com/v.mp4"])
  // {url:null}/{url:""}/{url:非字符串}/无 url 对象不得穿透计数（audit-127 P2-1）
  const objJunk = refSourcesOf({ image: [{ url: null }, { url: "" }, { url: 123 }, { foo: 1 }, null, "", "https://cdn.example.com/a.png"] })
  assert.deepEqual(objJunk.images, ["https://cdn.example.com/a.png"], "畸形对象必须归一为 null 后过滤")
  const objOk = refSourcesOf({ image: [{ url: "https://cdn.example.com/a.png" }, "https://cdn.example.com/a.png"] })
  assert.deepEqual(objOk.images, ["https://cdn.example.com/a.png"], "{url} 与字符串同 URL 仍去重")
})

test("refSourcesOf 只放行字符串与二进制：裸数字/布尔/NaN/嵌套数组不得穿透（audit-129 P3）", () => {
  const junk = refSourcesOf({ image: [123, true, false, NaN, ["https://cdn.example.com/nested.png"], "https://cdn.example.com/a.png"] })
  assert.deepEqual(junk.images, ["https://cdn.example.com/a.png"], "非字符串非二进制垃圾必须全过滤")
  const vids = refSourcesOf({ reference_videos: [0, false, "https://cdn.example.com/v.mp4"] })
  assert.deepEqual(vids.videos, ["https://cdn.example.com/v.mp4"])
  // 合法二进制仍透传并按内容去重
  const bin = refSourcesOf({ image: [Buffer.from([1, 2]), Buffer.from([1, 2]), new Uint8Array([3, 4])] })
  assert.equal(bin.images.length, 2, "同字节 Buffer 去重，不同 Uint8Array 保留")
  // 合法字符串形态不受影响
  const ok = refSourcesOf({ image: ["https://cdn.example.com/a.png", "data:image/png;base64,AAAA", { url: "https://cdn.example.com/a.png" }] })
  assert.deepEqual(ok.images, ["https://cdn.example.com/a.png", "data:image/png;base64,AAAA"])
  // 空白 url 与裸空白串 trim 后归一为 null，与 firstMedia 口径对齐（audit-129 P3-5）
  const ws = refSourcesOf({ image: [{ url: "   " }, "   ", "  https://cdn.example.com/a.png  "] })
  assert.deepEqual(ws.images, ["https://cdn.example.com/a.png"], "空白过滤、两端空格 trim 后去重")
})

test("parseMediaRequest：FormData 实例不覆盖 content-type，缺 boundary 不再静默吞成 {}（audit-123 P3-6）", async () => {
  const form = new FormData()
  form.append("prompt", "画一只猫")
  form.append("model", "ddesign/标准图片模型")
  const parsed = await parseMediaRequest({ body: form, headers: { "content-type": "multipart/form-data" } })
  assert.equal(parsed.body.prompt, "画一只猫", "FormData 实例必须解析出字段，不得静默 {}")
  assert.equal(parsed.body.model, "ddesign/标准图片模型")
})

test("parseMediaRequest：urlencoded 字符串体不再静默丢成 {}（audit-109 P3-1）", async () => {
  const raw = "prompt=cat&model=ddesign%2FQwen-Image%202.0%20(I2I)&n=2"
  const withHeader = await parseMediaRequest({ headers: { "content-type": "application/x-www-form-urlencoded" }, body: raw })
  assert.equal(withHeader.body.prompt, "cat")
  assert.equal(withHeader.body.n, "2")
  const noHeader = await parseMediaRequest({ body: raw })
  assert.equal(noHeader.body.prompt, "cat", "无 content-type 但形如 k=v& 也要按表单解")
  const repeated = await parseMediaRequest({ headers: { "content-type": "application/x-www-form-urlencoded" }, body: "prompt=x&image=a&image=b" })
  assert.deepEqual(repeated.body.image, ["a", "b"], "重复键收成数组")
})

test("parseMediaRequest：multipart 的 seconds 字段不再丢（audit-109 P3-2）", async () => {
  const form = new FormData()
  form.set("prompt", "cat")
  form.set("seconds", "10")
  // 用真实序列化体 + 真实 boundary 头（宿主转发的就是字节 + content-type）
  const carrier = new Response(form)
  const bytes = new Uint8Array(await carrier.arrayBuffer())
  const parsed = await parseMediaRequest({ headers: { "content-type": carrier.headers.get("content-type") }, body: bytes })
  assert.equal(parsed.body.seconds, "10")
  assert.equal(parsed.body.prompt, "cat")
})

test("带「· 免费N次」后缀的展示名：modelKnown 认识、apiIdOf 还原（audit-109 P3-10）", () => {
  assert.equal(modelKnown("HappyWan (V2V) · 免费2次"), true)
  assert.equal(modelKnown("ddesign/HappyWan (I2V) · 免费2次"), true)
  assert.equal(apiIdOf("HappyWan (V2V) · 免费2次"), apiIdOf("HappyWan (V2V)"))
  assert.equal(apiIdOf("HappyWan (I2V) · 免费2次"), apiIdOf("HappyWan (I2V)"))
  assert.notEqual(apiIdOf("HappyWan (V2V) · 免费2次"), "HappyWan (V2V) · 免费2次", "后缀名不能原样传给站点下单")
  // 全角数字后缀也要剥（audit-111 P3-6）
  assert.equal(modelKnown("HappyWan (V2V) · 免费２次"), true)
  assert.equal(apiIdOf("HappyWan (I2V) · 免费１０次"), apiIdOf("HappyWan (I2V)"))
})
