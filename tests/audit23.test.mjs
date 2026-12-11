// Round 23 (audit-149): regressions for A1-A8 found by the full-code audit.
// Test names kept ASCII on purpose (write-tool garble guard); assertions quote real source.
import assert from "node:assert/strict"
import test from "node:test"

import { DDesignPlugin } from "../index.mjs"
import { filesToSources, loaderHook, upstreamErrorFromText, usageHook } from "../src/auth.mjs"
import { uploadAsset } from "../src/asset.mjs"
import { createImage, createVideo, videoClarityOf } from "../src/media.mjs"
import { DesignError, errorResponse } from "../src/http.mjs"
import { MEDIA_BY_ID } from "../src/models.mjs"

const J = (data, status = 200) => new Response(JSON.stringify({ success: true, data }), { status, headers: { "content-type": "application/json" } })
const authOf = (cookie) => async () => ({ metadata: { cookie, csrf: "c" } })
const MP4_BYTES = Buffer.from([0, 0, 0, 24, 102, 116, 121, 112, 105, 115, 111, 109])
const AVIF_BYTES = Buffer.from([0, 0, 0, 24, 102, 116, 121, 112, 97, 118, 105, 102])
const PNG_BYTES = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64")

async function media(fetcher, path, body, cookie) {
  const hook = await loaderHook(fetcher)(authOf(cookie))
  return hook.fetch(`https://d.design/api/agent/v1${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
}

// ---- A1: chat-path 402 must carry credit:"exhausted" (was 429-only) ----

test("A1: envelope code 402 -> status 402 + credit exhausted (audit-149)", async () => {
  const r = upstreamErrorFromText(JSON.stringify({ success: false, code: 402, message: "balance low" }))
  assert.ok(r, "402 envelope must be recognized as error")
  assert.equal(r.status, 402)
  const body = await r.json()
  assert.equal(body.error.credit, "exhausted", "402 is inherent debt semantics, same as errorResponse")
})

test("A1: 429 without credit words still has no credit flag (guard)", async () => {
  const r = upstreamErrorFromText(JSON.stringify({ success: false, code: 429, message: "slow down" }))
  assert.equal(r.status, 429)
  const body = await r.json()
  assert.equal(body.error.credit, undefined)
})

// ---- A2: JSON-path video reference must be rejected before assetCreate ----

test("A2: image generation with JSON video URL ref -> 400 UNSUPPORTED_MEDIA, zero uploads (audit-149)", async () => {
  let creates = 0
  const fetcher = async (url) => {
    const u = String(url)
    if (u.startsWith("https://cdn.example")) return new Response(MP4_BYTES, { status: 200, headers: { "content-type": "video/mp4" } })
    if (u.includes("assetCreate")) { creates += 1; return J({ fileId: "x" }) }
    return J(null)
  }
  const r = await media(fetcher, "/images/generations", { model: "ddesign/Qwen-Image 2.0 (I2I)", prompt: "cat", image: ["https://cdn.example/clip.mp4"] }, "sid=a2-149")
  assert.equal(r.status, 400)
  assert.equal((await r.json()).error.code, "UNSUPPORTED_MEDIA")
  assert.equal(creates, 0, "must reject before assetCreate (no orphan upload)")
})

test("A2: uploadAsset accept=image rejects mp4 bytes even with .png filename (audit-149)", async () => {
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(MP4_BYTES, { status: 200, headers: { "content-type": "image/png" } })
  try {
    await assert.rejects(
      uploadAsset({ cookie: "sid=a2b", csrf: "c" }, "https://cdn.example/fake.png", { accept: "image" }),
      (e) => e.code === "UNSUPPORTED_MEDIA" && e.status === 400,
    )
  } finally {
    globalThis.fetch = realFetch
  }
})

test("A2: uploadAsset accept=video rejects image bytes (audit-149)", async () => {
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(PNG_BYTES, { status: 200, headers: { "content-type": "image/png" } })
  try {
    await assert.rejects(
      uploadAsset({ cookie: "sid=a2c", csrf: "c" }, "https://cdn.example/pic.png", { accept: "video" }),
      (e) => e.code === "UNSUPPORTED_MEDIA",
    )
  } finally {
    globalThis.fetch = realFetch
  }
})

// ---- A3: video size must map to clarity (1920x1080 was silently 720P) ----

test("A3: videoClarityOf maps by short side (audit-149)", () => {
  assert.equal(videoClarityOf({ width: 1920, height: 1080 }), "1080P")
  assert.equal(videoClarityOf({ width: 1080, height: 1920 }), "1080P")
  assert.equal(videoClarityOf({ width: 1280, height: 720 }), "720P")
  assert.equal(videoClarityOf({ width: 854, height: 480 }), "480P")
  assert.equal(videoClarityOf({}), null)
})

test("A3: createVideo size 1920x1080 -> clarity 1080P when model allows it (audit-149)", async () => {
  let captured = null
  const credential = { cookie: "sid=a3-149", csrf: "c", fetcher: async (url, init) => { captured = JSON.parse(init.body); return J({ publicId: "t1" }) } }
  const model = MEDIA_BY_ID.get("HappyWan Prime (V2V)")
  await createVideo(credential, { apiId: model.apiId, model: model.id, prompt: "cat", size: "1920x1080", videoRefs: ["fid-v"] })
  assert.equal(captured.clarity, "1080P", "size must drive clarity, not fall to 720P default")
})

test("A3: createVideo explicit clarity still wins over size (guard)", async () => {
  let captured = null
  const credential = { cookie: "sid=a3b-149", csrf: "c", fetcher: async (url, init) => { captured = JSON.parse(init.body); return J({ publicId: "t1" }) } }
  const model = MEDIA_BY_ID.get("HappyWan Prime (V2V)")
  await createVideo(credential, { apiId: model.apiId, model: model.id, prompt: "cat", size: "1920x1080", clarity: "480P", videoRefs: ["fid-v"] })
  assert.equal(captured.clarity, "480P")
})

// ---- A4: AVIF with .png filename must not bypass the upload gate ----

test("A4: multipart AVIF named .png -> 400 UNSUPPORTED_MEDIA, zero uploads (audit-149)", async () => {
  const plugin = await DDesignPlugin()
  let creates = 0
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    if (String(url).includes("assetCreate")) { creates += 1; return J({ fileId: "x" }) }
    return J(null)
  }
  try {
    const fd = new FormData()
    fd.append("prompt", "a cat")
    fd.append("model", "ddesign/Qwen-Image 2.0 (I2I)")
    fd.append("image", new File([AVIF_BYTES], "pic.png", { type: "image/png" }))
    const hook = await plugin.auth.loader(authOf("sid=a4-149"))
    const r = await hook.fetch("https://d.design/api/agent/v1/images/edits", { method: "POST", body: fd })
    assert.equal(r.status, 400)
    assert.equal((await r.json()).error.code, "UNSUPPORTED_MEDIA")
    assert.equal(creates, 0, "sniff must beat filename extension")
  } finally {
    globalThis.fetch = realFetch
  }
})

// ---- A5: multipart duplicate files dedupe by content hash ----

test("A5: filesToSources dedupes byte-identical files (audit-149)", async () => {
  const a = new File([PNG_BYTES], "a.png", { type: "image/png" })
  const b = new File([PNG_BYTES], "b.png", { type: "image/png" })
  const out = await filesToSources([a, b])
  assert.equal(out.length, 1, "same bytes twice must upload once")
  const c = new File([AVIF_BYTES], "c.avif", { type: "image/avif" })
  const out2 = await filesToSources([a, c])
  assert.equal(out2.length, 2, "different bytes stay separate")
})

// ---- A6: error:{} must not stringify to [object Object] ----

test("A6: envelope error object without message -> generic text, not [object Object] (audit-149)", async () => {
  const r = upstreamErrorFromText(JSON.stringify({ success: false, error: {} }))
  assert.ok(r)
  const body = await r.json()
  assert.ok(!body.error.message.includes("[object Object]"), `got: ${body.error.message}`)
  assert.equal(body.error.message, "堆友返回了错误")
})

test("A6: envelope error as string still passes through (guard)", async () => {
  const r = upstreamErrorFromText(JSON.stringify({ success: false, error: "boom" }))
  const body = await r.json()
  assert.equal(body.error.message, "boom")
})

// ---- A7: create POST timeout must be non-retryable (double-charge guard) ----

test("A7: createImage TIMEOUT -> SUBMIT_TIMEOUT 504 non-retryable (audit-149)", async () => {
  const credential = {
    cookie: "sid=a7-149", csrf: "c",
    fetcher: async (url) => {
      if (String(url).includes("integrateGenerate")) throw new DesignError("请求超时", { code: "TIMEOUT", retryable: true })
      return J(null)
    },
  }
  const model = MEDIA_BY_ID.get("Qwen-Image 2.0 (I2I)")
  let caught = null
  await assert.rejects(
    createImage(credential, { apiId: model.apiId, model: model.id, prompt: "cat" }),
    (e) => { caught = e; return e.code === "SUBMIT_TIMEOUT" && e.status === 504 },
  )
  assert.match(caught.message, /请勿直接重试/, "warning must tell agent not to blind-retry")
  const r = errorResponse(caught)
  assert.equal(r.status, 504, "host must not retry a possibly-submitted order")
  assert.match((await r.json()).error.message, /请勿直接重试/)
})

test("A7: createImage NETWORK stays retryable 503 (connection never established) (guard)", async () => {
  const credential = {
    cookie: "sid=a7b-149", csrf: "c",
    fetcher: async (url) => {
      if (String(url).includes("integrateGenerate")) throw new Error("ECONNREFUSED")
      return J(null)
    },
  }
  const model = MEDIA_BY_ID.get("Qwen-Image 2.0 (I2I)")
  await assert.rejects(
    createImage(credential, { apiId: model.apiId, model: model.id, prompt: "cat" }),
    (e) => e.code === "NETWORK",
  )
})

// ---- A8: usage card wording: unfinished tasks are not claimable yet ----

test("A8: usage window says 待完成 not 可领 (audit-149)", async () => {
  const fetcher = async (url) => {
    const u = String(url)
    if (u.includes("getPoint")) return J({ amount: 100 })
    if (u.includes("getUser")) return J({ username: "u" })
    if (u.includes("queryPointTaskNew")) return J([{ code: "X", name: "问卷", state: "INIT", taskType: "BASIC", rewardCount: 50 }])
    if (u.includes("getExpiringBalance")) return J({ pointCount: 0 })
    if (u.includes("getPointRecentPoint")) return J(null)
    return J(null)
  }
  const value = await usageHook(fetcher)(authOf("sid=a8-149"))
  const win = value.windows.find((w) => w.name === "任务")
  assert.ok(win, "tasks window present")
  assert.match(win.display, /^待完成 /, `got: ${win.display}`)
})