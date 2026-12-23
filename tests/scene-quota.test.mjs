// 2026-12-24 线上实测：d.design chat 上游在 HTTP 200 的 SSE / 裸 JSON 里回
// `businessCode: Nano banana pro该场景总额度已消耗完，请联系ideaLAB平台`（IRC-001）。
// 这是上游场景级额度耗尽，不是堆豆余额不足，也不是参数错误；旧版按未知错误报 502 + kept，
// 宿主据此锁模型 10 分钟。应归一成 429 + retry-after:60，且不打 credit=exhausted。
import test from "node:test"
import assert from "node:assert/strict"
import { loaderHook, upstreamErrorFromText } from "../src/auth.mjs"
import { chatErrorResponse, isSceneQuotaExhausted } from "../src/http.mjs"

const MSG = "businessCode: Nano banana pro该场景总额度已消耗完，请联系ideaLAB平台"
const SSE = [
  "event:meta",
  'data:{"traceId":"a3f8380c-dcbe-456a-b8b6-b388943be637"}',
  "",
  `data:${JSON.stringify({ error: { message: MSG, type: "invalid_request_error" }, type: "error" })}`,
  "",
  "data:[DONE]",
  "",
].join("\n")
const BARE = JSON.stringify({ code: "IRC-001", success: false, detailMessage: `${MSG}, traceId: 21504250`, message: MSG })

function loaderOf(body, ctype) {
  return loaderHook(async () => new Response(body, { headers: { "content-type": ctype } }))(async () => ({ key: "sid=offline" }))
}
async function chat(loaderPromise, stream) {
  const loader = await loaderPromise
  return loader.fetch("https://offline/api/agent/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", accept: stream ? "text/event-stream" : "application/json" },
    body: JSON.stringify({ model: "qwen4-max", stream, max_tokens: 16, messages: [{ role: "user", content: "hi" }] }),
  })
}

test("场景额度耗尽识别：区分堆豆余额不足与通道限流", () => {
  assert.equal(isSceneQuotaExhausted(MSG), true)
  assert.equal(isSceneQuotaExhausted("堆豆余额不足"), false)
  assert.equal(isSceneQuotaExhausted("Rate limit exceeded: allocated quota"), false)
})

test("流式 SSE 场景额度耗尽 → 429 + retry-after:60，不打 credit", async () => {
  const hit = upstreamErrorFromText(SSE)
  assert.equal(hit?.status, 429)
  assert.equal(hit.headers.get("retry-after"), "60")
  assert.notEqual(hit.headers.get("x-magpie-sign-in"), "expired")
  const body = await hit.json()
  assert.equal(body.error.type, "rate_limit_error")
  assert.equal(body.error.code, "rate_limited")
  assert.equal(body.error.credit, undefined)
  assert.match(body.error.message, /场景通道资源耗尽/)
  assert.match(body.error.message, /Nano banana pro \/ ideaLAB/)
  // 宿主按文案关键词判「余额不足」：给宿主的错误消息绝不能带这些词
  assert.doesNotMatch(body.error.message, /余额|欠费|充值|额度|堆豆不足|credit|balance|quota/i)
})

test("非流式裸 JSON IRC-001 场景额度耗尽同样 → 429，不误报 502/402", async () => {
  const hit = upstreamErrorFromText(BARE)
  assert.equal(hit?.status, 429)
  const body = await hit.json()
  assert.equal(body.error.credit, undefined)
  assert.match(body.error.message, /场景通道资源耗尽/)
  assert.doesNotMatch(body.error.message, /余额|欠费|充值|额度|堆豆不足|credit|balance|quota/i)
})

test("loader 流式与非流式两条路径都回 429 + retry-after:60", async () => {
  for (const [stream, body, ctype] of [[true, SSE, "text/event-stream"], [false, BARE, "application/json"]]) {
    const res = await chat(loaderOf(body, ctype), stream)
    assert.equal(res.status, 429, `stream=${stream} 应 429`)
    assert.equal(res.headers.get("retry-after"), "60")
    const json = await res.json()
    assert.equal(json.error.type, "rate_limit_error")
    assert.equal(json.error.credit, undefined)
  }
})

test("回归：普通上游故障仍 502 + kept；真实堆豆不足仍 credit=exhausted", async () => {
  const broken = upstreamErrorFromText('data:{"error":{"message":"upstream exploded","type":"server_error"}}\n\n')
  assert.equal(broken?.status, 502)
  assert.equal(broken.headers.get("x-magpie-sign-in"), "kept")
  assert.equal((await broken.json()).error.credit, undefined)
  const owed = chatErrorResponse(429, "堆豆不足", { quota: true })
  assert.equal((await owed.json()).error.credit, "exhausted")
  assert.equal(owed.headers.get("retry-after"), "60")
})
