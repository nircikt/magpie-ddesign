// 1.2.6 改进回归：显示、模型校验、错误分类、媒体参数、cost/并发/测试选模。
import test from "node:test"
import assert from "node:assert/strict"

import { actionHook, modelKnown, upstreamErrorFromText, usageHook } from "../src/auth.mjs"
import { configHook, modelsHook } from "../src/hooks.mjs"
import { DDesignPlugin } from "../index.mjs"
import { MEDIA_MODELS } from "../src/models.mjs"
import { createVideo } from "../src/media.mjs"
import { handleImage, handleVideo } from "../src/media-handlers.mjs"

const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } })
const authOf = (cookie) => async () => ({ metadata: { cookie, csrf: "c" } })

test("今日到期按堆豆而不是「个」显示，堆豆窗口标明钱包余额", async () => {
  const fetcher = async (url) => {
    const target = String(url)
    if (target.includes("getPoint")) return json({ success: true, data: { amount: 180, userId: "u", teamId: "DUIYOU" } })
    if (target.includes("getExpiringBalance")) return json({ success: true, data: { pointCount: 80 } })
    if (target.includes("queryPointTaskNew")) return json({ success: true, data: [] })
    if (target.includes("queryPointRecords")) return json({ success: true, data: { list: [] } })
    if (target.includes("getPointRecentPoint")) return json({ success: true, data: { pointCount: 0 } })
    return json({ success: true, data: null })
  }
  const usage = await usageHook(fetcher)(authOf("sid=ux-wallet"))
  const wallet = usage.windows.find((w) => w.name === "堆豆")
  assert.match(wallet.display, /钱包余额/)
  assert.match(wallet.detail, /上游场景通道/)
  const due = usage.windows.find((w) => w.name === "今日到期")
  assert.equal(due.display, "80 堆豆")
  assert.doesNotMatch(due.display, /个今天到期/)
  const refreshed = await actionHook(fetcher)(authOf("sid=ux-refresh"), null, { id: "refresh" })
  assert.match(refreshed.message, /80 堆豆今天到期/)
})

test("businessCode 通用分类：模型 404、rate-limit 429 不打 credit、未知 502", async () => {
  const model = await upstreamErrorFromText('data:{"error":{"message":"businessCode: CE-001 模型不存在"}}\n\n')
  assert.equal(model?.status, 404)
  assert.equal((await model.json()).error.type, "model_not_found")

  const rated = await upstreamErrorFromText('data:{"error":{"message":"businessCode: rate_limit_exceeded"}}\n\n')
  assert.equal(rated?.status, 429)
  const ratedBody = await rated.json()
  assert.equal(ratedBody.error.credit, undefined)
  assert.equal(rated.headers.get("retry-after"), "60")

  const unknown = await upstreamErrorFromText('data:{"error":{"message":"businessCode: IRC-999"}}\n\n')
  assert.equal(unknown?.status, 502)
})

test("32 位 publicId 只认媒体表内 ID，未知 ID 不再白跑上游", () => {
  const known = MEDIA_MODELS[0].apiId
  assert.equal(modelKnown(known), true)
  assert.equal(modelKnown("0123456789abcdef0123456789abcdef"), false)
})

test("config/models 带 testPicks 与文本 cost；media 不伪造 cost", async () => {
  const config = { provider: {} }
  await configHook()(config)
  const provider = config.provider.ddesign
  assert.ok(provider.testPicks.includes("qwen4-max"))
  assert.equal(provider.models["qwen4-max"].cost.input, 0.15)
  assert.equal(provider.models["qwen4-max"].cost.output, 0.6)
  assert.equal(provider.models["gpt-6.1-sol"].cost, undefined)
  assert.equal(provider.models[provider.testPicks[0]].modalities.output[0], "text")

  const entries = await modelsHook()()
  assert.equal(entries["qwen4-max"].cost.input, 0.15)
  assert.equal(entries["qwen4-max"].cost.output, 0.6)
  assert.ok(entries["qwen4-max"].capabilities.output.text)
})

test("DDESIGN_MAX_CONCURRENCY 可选生效，默认仍为 1", async () => {
  const previous = process.env.DDESIGN_MAX_CONCURRENCY
  try {
    delete process.env.DDESIGN_MAX_CONCURRENCY
    const normal = await DDesignPlugin()
    assert.equal(normal.auth.maxConcurrency, 1)
    process.env.DDESIGN_MAX_CONCURRENCY = "2"
    const parallel = await DDesignPlugin()
    assert.equal(parallel.auth.maxConcurrency, 2)
  } finally {
    if (previous === undefined) delete process.env.DDESIGN_MAX_CONCURRENCY
    else process.env.DDESIGN_MAX_CONCURRENCY = previous
  }
})

test("createVideo 透传 enableAudio / enableMultiShots", async () => {
  const target = MEDIA_MODELS.find((item) => item.group === "V2V")
  const calls = []
  const original = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ target: String(url), body: typeof init.body === "string" ? JSON.parse(init.body) : null })
    return json({ success: true, data: { publicId: "video-pub" } })
  }
  try {
    await createVideo({ cookie: "sid=video-options", csrf: "c" }, {
      apiId: target.apiId, model: target.id, prompt: "猫", enableAudio: true, enableMultiShots: true,
    })
    const body = calls.find((call) => call.target.includes("integrateGenerateVideo")).body
    assert.equal(body.enableAudio, true)
    assert.equal(body.enableMultiShots, true)
  } finally {
    globalThis.fetch = original
  }
})

test("图片 b64_json 返回 base64；mask 与视频 b64_json 明确 400", async () => {
  const target = MEDIA_MODELS.find((item) => item.kind === "image")
  const calls = []
  const fetcher = async (url) => {
    const text = String(url)
    calls.push(text)
    if (text.includes("listIntegrateModel")) return json({ success: true, data: {} })
    if (text.includes("integrateGenerate")) return json({ success: true, data: { publicId: "image-pub" } })
    if (text.includes("records/detail")) return json({ success: true, data: { state: "FINISHED", worksItems: [{ fileId: "asset-1" }], costPoint: 1 } })
    if (text.includes("asset/preview")) return new Response(Buffer.from([1, 2, 3]), { status: 200 })
    return json({ success: true, data: null })
  }
  const credential = { cookie: "sid=media-options", csrf: "c", fetcher }
  const response = await handleImage(credential, {
    method: "POST",
    body: JSON.stringify({ model: target.id, prompt: "猫", n: 1, response_format: "b64_json" }),
  })
  assert.equal(response.status, 200)
  assert.equal((await response.json()).data[0].b64_json, Buffer.from([1, 2, 3]).toString("base64"))

  await assert.rejects(
    () => handleImage(credential, { method: "POST", body: JSON.stringify({ model: target.id, prompt: "猫", mask: "https://x/mask.png" }) }),
    (error) => error.code === "UNSUPPORTED_PARAM" && error.status === 400,
  )
  const video = MEDIA_MODELS.find((item) => item.kind === "video")
  await assert.rejects(
    () => handleVideo(credential, { method: "POST", body: JSON.stringify({ model: video.id, prompt: "猫", response_format: "b64_json" }) }),
    (error) => error.code === "UNSUPPORTED_PARAM" && error.status === 400,
  )
})
