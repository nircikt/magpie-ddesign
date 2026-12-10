import test from "node:test"
import assert from "node:assert/strict"

import { DesignError, errorResponse, isModelLevelError, isSignInError, request } from "../src/http.mjs"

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
