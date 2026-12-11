import test from "node:test"
import assert from "node:assert/strict"

import { createImage, createVideo, checkVideoInput, estimateSize, specOf } from "../src/media.mjs"
import { MEDIA_MODELS } from "../src/models.mjs"

const CREDENTIAL = { cookie: "test=1", csrf: "csrf" }

function stubFetch(handlers) {
  const original = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url)
    const body = typeof init.body === "string" ? JSON.parse(init.body) : null
    calls.push({ target, body })
    for (const [pattern, handler] of handlers) {
      if (target.includes(pattern)) return handler(body, target)
    }
    return new Response(JSON.stringify({ success: true, data: {} }), { status: 200, headers: { "content-type": "application/json" } })
  }
  return { calls, restore: () => { globalThis.fetch = original } }
}

const json = (data) => new Response(JSON.stringify(data), { status: 200, headers: { "content-type": "application/json" } })

test("specOf 用展示名区分同 apiId 的 I2V / V2V 变体", () => {
  const i2v = MEDIA_MODELS.find((item) => item.name === "Wan2.6 (I2V) · 免费2次")
  const v2v = MEDIA_MODELS.find((item) => item.name === "Wan2.6 (V2V) · 免费2次")
  assert.ok(i2v && v2v)
  assert.equal(i2v.apiId, v2v.apiId)
  assert.equal(specOf(i2v.apiId, i2v.name).videoGenerateType, "I2V")
  // 宿主传的是展示 id，不是带「· 免费N次」的名字——按 id 必须也命中 I2V
  assert.equal(specOf(i2v.apiId, i2v.id).videoGenerateType, "I2V")
  assert.equal(specOf(v2v.apiId, v2v.id).videoGenerateType, "V2V")
  assert.equal(specOf(v2v.apiId, v2v.name).videoGenerateType, "V2V")
})

test("specOf 剥免费后缀与 modelKnown/apiIdOf 对齐：全角/多位数/双空格不误判 V2V（audit-115 P2-1/P3-4）", () => {
  const i2v = MEDIA_MODELS.find((item) => item.name === "Wan2.6 (I2V) · 免费2次")
  assert.ok(i2v)
  for (const variant of [
    "Wan2.6 (I2V) · 免费２次",
    "Wan2.6 (I2V) · 免费12次",
    "Wan2.6 (I2V) ·  免费2次",
    "ddesign/Wan2.6 (I2V) · 免费２次",
    "Wan2.6 (I2V) · 免费2次 ",
  ]) {
    assert.equal(specOf(i2v.apiId, variant).videoGenerateType, "I2V", variant)
  }
  assert.equal(specOf(i2v.apiId, "Wan2.6 (V2V) · 免费２次").videoGenerateType, "V2V")
})

test("estimateSize 按清晰度与比例推尺寸", () => {
  assert.deepEqual(estimateSize("2K", "1_1"), { width: 2048, height: 2048 })
  assert.deepEqual(estimateSize("2K", "16_9"), { width: 2048, height: 1152 })
  assert.deepEqual(estimateSize("1080P", "9_16"), { width: 1080, height: 1920 })
  assert.equal(estimateSize("", "1_1"), null)
})

test("createImage 把非法尺寸纠偏到模型允许的分辨率", async () => {
  const target = MEDIA_MODELS.find((item) => /标准图片模型/.test(item.name))
  assert.deepEqual(target.resolutions, ["2K"])
  const stub = stubFetch([
    ["listIntegrateModel", () => json({ success: true, data: { I2I: [], V2V: [], I2V: [] } })],
    ["integrateGenerate", () => json({ success: true, data: { publicId: "pub-1" } })],
  ])
  try {
    const result = await createImage(CREDENTIAL, { apiId: target.apiId, model: target.name, prompt: "猫", n: 3, size: "4096x4096" })
    const body = stub.calls.find((call) => call.target.includes("integrateGenerate")).body
    assert.equal(body.clarity, "2K")
    assert.equal(body.picNum, 1)
    assert.equal(body.width, 2048)
    assert.equal(body.height, 2048)
    assert.equal(result.publicId, "pub-1")
  } finally {
    stub.restore()
  }
})

test("createImage 把参考图放进 picFiles", async () => {
  const target = MEDIA_MODELS.find((item) => item.kind === "image" && item.uploadMax > 0)
  const stub = stubFetch([
    ["listIntegrateModel", () => json({ success: true, data: { I2I: [], V2V: [], I2V: [] } })],
    ["integrateGenerate", () => json({ success: true, data: { publicId: "pub-2" } })],
  ])
  try {
    await createImage(CREDENTIAL, { apiId: target.apiId, model: target.name, prompt: "猫", refs: ["production/user/a.png", "production/user/b.png"] })
    const body = stub.calls.find((call) => call.target.includes("integrateGenerate")).body
    assert.deepEqual(body.picFiles, [{ fileId: "production/user/a.png" }, { fileId: "production/user/b.png" }])
  } finally {
    stub.restore()
  }
})

test("createVideo 按模型分组给 videoGenerateType 与首尾帧字段", async () => {
  // 用 id（宿主实际传的就是 id），且挑首尾帧都支持的 I2V
  const target = MEDIA_MODELS.find((item) => item.group === "I2V" && item.firstFrame && item.lastFrame)
  const stub = stubFetch([
    ["listIntegrateModel", () => json({ success: true, data: { I2I: [], V2V: [], I2V: [] } })],
    ["integrateGenerateVideo", () => json({ success: true, data: { publicId: "pub-3" } })],
  ])
  try {
    const result = await createVideo(CREDENTIAL, {
      apiId: target.apiId,
      model: target.id,
      prompt: "猫翻身",
      duration: 8,
      ratio: "16_9",
      clarity: "1080P",
      firstFrame: "production/user/first.png",
      lastFrame: "production/user/last.png",
    })
    const body = stub.calls.find((call) => call.target.includes("integrateGenerateVideo")).body
    assert.equal(body.videoGenerateType, "I2V")
    assert.deepEqual(body.picFiles, [{ fileId: "production/user/first.png" }])
    assert.deepEqual(body.lastFrameFiles, [{ fileId: "production/user/last.png" }])
    assert.equal(body.duration, 8)
    assert.equal(body.clarity, "1080P")
    assert.equal(result.params.type, "I2V")
  } finally {
    stub.restore()
  }
})

test("createVideo 时长超出模型上限时夹紧", async () => {
  // V2V 不需要首帧
  const target = MEDIA_MODELS.find((item) => item.group === "V2V" && item.durations.length > 0)
  const max = Math.max(...target.durations)
  const stub = stubFetch([
    ["listIntegrateModel", () => json({ success: true, data: { I2I: [], V2V: [], I2V: [] } })],
    ["integrateGenerateVideo", () => json({ success: true, data: { publicId: "pub-4" } })],
  ])
  try {
    await createVideo(CREDENTIAL, { apiId: target.apiId, model: target.id, prompt: "猫", duration: 999 })
    const body = stub.calls.find((call) => call.target.includes("integrateGenerateVideo")).body
    assert.equal(body.duration, max)
  } finally {
    stub.restore()
  }
})

test("I2V 模型没给首帧时直接报 MISSING_FIRST_FRAME，不发坏单", async () => {
  const target = MEDIA_MODELS.find((item) => item.group === "I2V" && item.firstFrame === true)
  const stub = stubFetch([
    ["listIntegrateModel", () => json({ success: true, data: { I2I: [], V2V: [], I2V: [] } })],
  ])
  try {
    await assert.rejects(
      () => createVideo(CREDENTIAL, { apiId: target.apiId, model: target.id, prompt: "猫" }),
      (error) => error.code === "MISSING_FIRST_FRAME",
    )
    assert.equal(stub.calls.some((call) => call.target.includes("integrateGenerateVideo")), false)
  } finally {
    stub.restore()
  }
})

test("目录标了 firstFrame:false 的 I2V 变体不能同时被两条规则锁死", () => {
  const targets = MEDIA_MODELS.filter((item) => item.group === "I2V" && item.firstFrame === false)
  assert.ok(targets.length >= 2)
  for (const target of targets) {
    assert.doesNotThrow(() => checkVideoInput({ apiId: target.apiId, model: target.id, prompt: "猫", hasFirstFrame: false }))
    assert.throws(
      () => checkVideoInput({ apiId: target.apiId, model: target.id, prompt: "猫", hasFirstFrame: true }),
      (error) => error.code === "UNSUPPORTED_FIRST_FRAME",
    )
  }
})

test("createImage 按 uploadMax / promptMax 拦住超上限请求", async () => {
  const target = MEDIA_MODELS.find((item) => /自由灵感模版/.test(item.name))
  assert.equal(target.uploadMax, 1)
  await assert.rejects(
    () => createImage(CREDENTIAL, { apiId: target.apiId, model: target.id, prompt: "猫", refs: ["a", "b"] }),
    (error) => error.code === "TOO_MANY_REFERENCES",
  )
  await assert.rejects(
    () => createImage(CREDENTIAL, { apiId: target.apiId, model: target.id, prompt: "长".repeat(target.promptMax + 1) }),
    (error) => error.code === "PROMPT_TOO_LONG",
  )
})

test("createVideo 分别按图片/视频参考上限拦住超上限请求", async () => {
  const target = MEDIA_MODELS.find((item) => /可灵3\.0 Omni/.test(item.name) && item.group === "V2V")
  assert.equal(target.refVideoMax, 1)
  await assert.rejects(
    () => createVideo(CREDENTIAL, { apiId: target.apiId, model: target.id, prompt: "猫", refs: [], imageRefs: ["i"], videoRefs: ["v1", "v2"] }),
    (error) => error.code === "TOO_MANY_REFERENCES" && /参考视频/.test(error.message),
  )
  await assert.rejects(
    () => createVideo(CREDENTIAL, { apiId: target.apiId, model: target.id, prompt: "长".repeat(target.promptMax + 1), refs: [] }),
    (error) => error.code === "PROMPT_TOO_LONG",
  )
})
