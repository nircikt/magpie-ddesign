import test from "node:test"
import assert from "node:assert/strict"

import { DesignError, errorResponse, isModelLevelError, isSignInError, readResponseText, request } from "../src/http.mjs"
import { withFetcher } from "../src/fetch-impl.mjs"

async function bodyOf(response) {
  return JSON.parse(await response.text())
}

test("登录失效 → 401 authentication_error", async () => {
  const response = errorResponse(new DesignError("登录已失效", { code: "SIGN_IN_REQUIRED" }))
  assert.equal(response.status, 401)
  const body = await bodyOf(response)
  assert.equal(body.error.type, "authentication_error")
  assert.equal(body.error.code, "SIGN_IN_REQUIRED")
})

test("模型级错误 → 404 model_not_found，不当账号失败", async () => {
  for (const code of ["CE-001", "CE-011", "PL-004"]) {
    const response = errorResponse(new DesignError("模型不可用", { code }))
    assert.equal(response.status, 404, code)
    assert.equal((await bodyOf(response)).error.type, "model_not_found")
    assert.equal(isModelLevelError(new DesignError("x", { code })), true)
  }
})

test("参数类错误 → 400 invalid_request_error", async () => {
  const response = errorResponse(new DesignError("只支持图片", { code: "UNSUPPORTED_MEDIA" }))
  assert.equal(response.status, 400)
  assert.equal((await bodyOf(response)).error.type, "invalid_request_error")
})

test("网络/超时 → 503，取消 → 499", async () => {
  assert.equal(errorResponse(new DesignError("超时", { code: "TIMEOUT" })).status, 503)
  assert.equal(errorResponse(new DesignError("网络", { code: "NETWORK" })).status, 503)
  assert.equal(errorResponse(new DesignError("取消", { code: "ABORTED" })).status, 499)
})

test("402 欠费 → credit=exhausted，与 429 额度耗尽同口径（audit-141 P3-7）", async () => {
  const response = errorResponse(new DesignError("账户欠费", { status: 402 }))
  assert.equal(response.status, 402)
  const body = await bodyOf(response)
  assert.equal(body.error.credit, "exhausted", "402 是天然欠费语义，必须打 credit 标记供宿主更新额度卡片")
  assert.match(body.error.message, /额度不足/, "欠费文案须改写")
})

test("429 的文案同时含额度与充值词，避免网关指数重试", async () => {
  const response = errorResponse(new DesignError("请求过于频繁", { status: 429, retryable: true }))
  assert.equal(response.status, 429)
  const body = await bodyOf(response)
  assert.doesNotMatch(body.error.message, /余额不足/)
  assert.equal(body.error.credit, undefined)
})

test("额度类 429 才改写文案并打 credit 标记", async () => {
  const response = errorResponse(new DesignError("堆豆不足", { code: "QUOTA_LIMIT", status: 429, retryable: false }))
  assert.equal(response.status, 429)
  const body = await bodyOf(response)
  assert.match(body.error.message, /余额不足/)
  assert.match(body.error.message, /充值/)
  assert.equal(body.error.credit, "exhausted")
})

test("字符串业务码与数字状态码都按同一张表映射", async () => {
  const model = errorResponse(new DesignError("模型不可用", { code: "CE-011", status: 200 }))
  assert.equal(model.status, 404)
  assert.equal((await bodyOf(model)).error.type, "model_not_found")
  const badRequest = errorResponse(new DesignError("参数不对", { code: "PROMPT_TOO_LONG", status: 200 }))
  assert.equal(badRequest.status, 400)
  assert.equal((await bodyOf(badRequest)).error.type, "invalid_request_error")
  const forbidden = errorResponse(new DesignError("没权限", { code: "403", status: 200 }))
  assert.equal(forbidden.status, 403)
  assert.equal((await bodyOf(forbidden)).error.type, "permission_error")
})

test("NO_PERMISSION + 上游显式 403 保留 permission_error，不被模型码覆盖成 404（audit-127 P3-1 回归）", async () => {
  const forbidden = errorResponse(new DesignError("这个模型要 VIP", { code: "NO_PERMISSION", status: 403 }))
  assert.equal(forbidden.status, 403)
  assert.equal((await forbidden.json()).error.type, "permission_error")
  assert.equal(forbidden.headers.get("x-magpie-sign-in"), "kept")
  // raw 缺省时仍按码表归 404 model_not_found（模型级，不当账号失败）
  const noRaw = errorResponse(new DesignError("没权限", { code: "NO_PERMISSION" }))
  assert.equal(noRaw.status, 404)
  assert.equal((await noRaw.json()).error.type, "model_not_found")
  // 登录失效优先于 403 守卫：SIGN_IN_REQUIRED + 403 仍报 401 authentication_error
  const signIn = errorResponse(new DesignError("登录失效", { code: "SIGN_IN_REQUIRED", status: 403 }))
  assert.equal(signIn.status, 401)
  assert.equal((await signIn.json()).error.type, "authentication_error")
})

test("MODEL_CODES + 上游显式 429/5xx 保留厂商语义，不被盖成 404（audit-129 P3-2）", async () => {
  const limited = errorResponse(new DesignError("限流", { code: "NO_PERMISSION", status: 429 }))
  assert.equal(limited.status, 429)
  assert.equal((await limited.json()).error.type, "rate_limit_error")
  assert.equal(limited.headers.get("retry-after"), "60", "429 必须带 retry-after")
  const crashed = errorResponse(new DesignError("站点故障", { code: "CE-011", status: 503 }))
  assert.equal(crashed.status, 502)
  assert.equal(crashed.headers.get("x-magpie-sign-in"), "kept", "5xx 必须标 kept")
  // 无厂商状态时模型码仍归 404
  const noRaw = errorResponse(new DesignError("模型不可用", { code: "CE-011" }))
  assert.equal(noRaw.status, 404)
  assert.equal((await noRaw.json()).error.type, "model_not_found")
})

test("其余上游故障 → 502", async () => {
  const response = errorResponse(new DesignError("站点崩了", { status: 500 }))
  assert.equal(response.status, 502)
  assert.equal((await bodyOf(response)).error.type, "upstream_error")
})

test("isSignInError 只认登录类码", () => {
  assert.equal(isSignInError(new DesignError("x", { code: "SIGN_IN_REQUIRED" })), true)
  assert.equal(isSignInError(new DesignError("x", { code: "CE-001" })), false)
})

test("403 / 5xx 标 kept：模型权限与站点故障都不是登录失效", async () => {
  const forbidden = errorResponse(new DesignError("这个模型要 VIP", { status: 403 }))
  assert.equal(forbidden.status, 403)
  assert.equal(forbidden.headers.get("x-magpie-sign-in"), "kept")
  assert.equal((await forbidden.json()).error.type, "permission_error")
  const crashed = errorResponse(new DesignError("站点崩了", { status: 500 }))
  assert.equal(crashed.status, 502)
  assert.equal(crashed.headers.get("x-magpie-sign-in"), "kept")
})

test("request 层：裸 429 限流信封不得标成 QUOTA_LIMIT，额度信封才标", async () => {
  const real = globalThis.fetch
  const credential = { cookie: "sid=x", csrf: "c" }
  try {
    globalThis.fetch = async () => new Response(JSON.stringify({ success: false, code: "429", message: "请求过于频繁" }), { status: 429, headers: { "content-type": "application/json" } })
    const limited = await request(credential, "/api/point/getPoint", { retries: 0 }).catch((error) => error)
    assert.ok(limited instanceof DesignError)
    assert.notEqual(limited.code, "QUOTA_LIMIT")
    assert.equal(limited.status, 429)
    const body = await (await errorResponse(limited)).json()
    assert.doesNotMatch(body.error.message, /余额不足/)
    assert.equal(body.error.credit, undefined)

    globalThis.fetch = async () => new Response(JSON.stringify({ success: false, code: "POINT_NOT_ENOUGH", message: "堆豆不足" }), { status: 200, headers: { "content-type": "application/json" } })
    const exhausted = await request(credential, "/api/v1/aigc/records/integrateGenerate", { method: "POST", body: {}, retries: 0 }).catch((error) => error)
    assert.equal(exhausted.code, "QUOTA_LIMIT")
    assert.equal(exhausted.status, 429)
    assert.equal(exhausted.retryable, false)
  } finally {
    globalThis.fetch = real
  }
})

test("request 取消语义：signal 已 abort 时不重发、按 ABORTED 报（注入 fetch 抛普通错误也一样）", async () => {
  for (const method of ["GET", "POST"]) {
    const controller = new AbortController()
    let calls = 0
    const credential = withFetcher({ cookie: "sid=test", csrf: "c" }, async () => {
      calls += 1
      controller.abort()
      throw new TypeError("宿主注入 fetch 把 abort 包成了普通错误")
    })
    const error = await request(credential, "/api/point/getPoint", {
      method,
      body: method === "POST" ? {} : undefined,
      signal: controller.signal,
    }).catch((e) => e)
    assert.ok(error instanceof DesignError)
    assert.equal(error.code, "ABORTED", `${method} 取消必须报 ABORTED`)
    assert.equal(calls, 1, `${method} 取消后不得重发真实请求`)
    assert.equal((await errorResponse(error)).status, 499)
  }
})

test("request 未取消的 GET 连接错误仍只重试一次，POST 不重试", async () => {
  let getCalls = 0
  const getCredential = withFetcher({ cookie: "sid=test", csrf: "c" }, async () => {
    getCalls += 1
    throw new TypeError("connection reset")
  })
  const getError = await request(getCredential, "/api/point/getPoint", {}).catch((e) => e)
  assert.equal(getError.code, "NETWORK")
  assert.equal(getCalls, 2, "GET 连接层错误重试一次")
  let postCalls = 0
  const postCredential = withFetcher({ cookie: "sid=test", csrf: "c" }, async () => {
    postCalls += 1
    throw new TypeError("connection reset")
  })
  const postError = await request(postCredential, "/api/asset/assetCreate", { method: "POST", body: {} }).catch((e) => e)
  assert.equal(postError.code, "NETWORK")
  assert.equal(postCalls, 1, "POST 绝不重试")
})

test("readResponseText 空闲看门狗：首字节后上游挂死按 TIMEOUT 报错，不永久等", async () => {
  const stalled = new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"partial":'))
      // 之后永不 enqueue 也不 close：模拟首字节后挂死
    },
  }), { status: 200 })
  const started = Date.now()
  const error = await readResponseText(stalled, 60).catch((e) => e)
  assert.ok(error instanceof DesignError)
  assert.equal(error.code, "TIMEOUT")
  assert.ok(Date.now() - started < 2000, "看门狗必须及时触发")
})

test("DDESIGN_DEBUG 只认 \"1\"：设 0 想关不能反而打开（audit-111 P3-5）", async () => {
  const stub = async () => new Response(JSON.stringify({ success: false, code: "X", message: "boom" }), { status: 500 })
  const credential = withFetcher({ cookie: "sid=debug-gate-test" }, stub)
  const lines = []
  const origError = console.error
  console.error = (...args) => lines.push(args.join(" "))
  const prev = process.env.DDESIGN_DEBUG
  try {
    process.env.DDESIGN_DEBUG = "0"
    await request(credential, "/api/x", { method: "POST", body: {} }).catch(() => {})
    assert.equal(lines.length, 0, "DDESIGN_DEBUG=0 必须静默")
    process.env.DDESIGN_DEBUG = "1"
    await request(credential, "/api/x", { method: "POST", body: {} }).catch(() => {})
    assert.ok(lines.some((line) => line.includes("[ddesign-debug]")), "=1 打开诊断")
  } finally {
    console.error = origError
    if (prev === undefined) delete process.env.DDESIGN_DEBUG
    else process.env.DDESIGN_DEBUG = prev
  }
})
