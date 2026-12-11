// 第二十二轮（audit-147）：生成链路端到端真跑发现的 P2/P3 回归。
// 之前 175 条测试止步于 assetCreate 的 probe-stop，这里把上传→建单→轮询→格式化整条链跑通。
import assert from "node:assert/strict"
import test from "node:test"
import https from "node:https"
import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"

import { DDesignPlugin } from "../index.mjs"
import { loaderHook } from "../src/auth.mjs"
import { mediaDirectory } from "../src/media.mjs"

const J = (data, status = 200) => new Response(JSON.stringify({ success: true, data }), { status, headers: { "content-type": "application/json" } })
const authOf = (cookie) => async () => ({ metadata: { cookie, csrf: "c" } })
const PNG_BYTES = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64")

// 假 OSS PUT：node:https.request 补丁，回 200，让上传链离线跑通。
function withOss(fn) {
  const real = https.request
  https.request = (opts, cb) => {
    const res = new PassThrough()
    res.statusCode = 200
    const req = new EventEmitter()
    req.write = () => {}
    req.end = () => { process.nextTick(() => { cb(res); res.end() }) }
    req.destroy = () => {}
    req.setTimeout = () => {}
    req.on = () => req
    return req
  }
  return Promise.resolve(fn()).finally(() => { https.request = real })
}

// 全链 fetcher 桩：记录调用，可配 works/confirm 行为。
function chainStub({ works = [{ fileId: "p/a.png" }], confirmOk = true, failConfirmAt = 0 } = {}) {
  const calls = []
  let creates = 0
  let detail = 0
  const fetcher = async (url, init = {}) => {
    const u = String(url)
    calls.push({ u, body: init.body ? JSON.parse(init.body) : null })
    if (u.startsWith("https://cdn.example")) return new Response(PNG_BYTES, { status: 200, headers: { "content-type": "image/png" } })
    if (u.includes("assetCreate")) { creates += 1; return J({ fileId: `fid-${creates}`, accessKeyId: "AK", accessKeySecret: "SK", bucket: "b", region: "oss-cn", key: `k/${creates}`, stsToken: "STS" }) }
    if (u.includes("assetConfirm")) {
      if (!confirmOk || (failConfirmAt && creates >= failConfirmAt)) return new Response(JSON.stringify({ success: false, code: "CE-999", message: "confirm denied" }), { status: 200, headers: { "content-type": "application/json" } })
      return J({ fileId: `production/user/fid-${creates}.png`, url: "https://cdn/x.png" })
    }
    if (u.includes("listIntegrateModel")) return J([])
    if (u.includes("integrateGenerate")) return J({ publicId: "t1" })
    if (u.includes("records/detail")) { detail += 1; return J(detail < 2 ? { state: "RUNNING" } : { state: "FINISHED", costPoint: 10, worksItems: works }) }
    return J(null)
  }
  return { fetcher, calls, creates: () => creates }
}

async function media(fetcher, path, body, cookie) {
  const hook = await loaderHook(fetcher)(authOf(cookie))
  return hook.fetch(`https://d.design/api/agent/v1${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
}

test("P2-1 图片模型拒收视频参考素材：multipart mp4 不上传不下单（audit-147）", async () => {
  const plugin = await DDesignPlugin()
  const stub = chainStub()
  const realFetch = globalThis.fetch
  globalThis.fetch = stub.fetcher
  try {
    const fd = new FormData()
    fd.append("prompt", "a cat")
    fd.append("model", "ddesign/Qwen-Image 2.0 (I2I)")
    fd.append("image", new File([Buffer.from([0, 0, 0, 24, 102, 116, 121, 112, 105, 115, 111, 109])], "clip.mp4", { type: "video/mp4" }))
    const hook = await plugin.auth.loader(authOf("sid=p2-1"))
    const r = await hook.fetch("https://d.design/api/agent/v1/images/edits", { method: "POST", body: fd })
    assert.equal(r.status, 400, "视频参考须 400 拒绝")
    assert.equal((await r.json()).error.code, "UNSUPPORTED_MEDIA")
    assert.equal(stub.creates(), 0, "不得上传任何素材（拒在上传前）")
  } finally {
    globalThis.fetch = realFetch
  }
})

test("P3-2 请求张数与实回不符：附 requested/returned/warning（audit-147）", async () => {
  const stub = chainStub({ works: [{ fileId: "p/a.png" }, { fileId: "p/b.png" }] })
  const r = await media(stub.fetcher, "/images/generations", { model: "ddesign/Qwen-Image 2.0 (I2I)", prompt: "cat", n: 4 }, "sid=p3-2")
  assert.equal(r.status, 200)
  const body = await r.json()
  assert.equal(body.data.length, 2)
  assert.equal(body.requested, 4)
  assert.equal(body.returned, 2)
  assert.match(body.warning, /请求 4 张，站点实际返回 2 张/)
})

test("P3-2 张数相符：无 warning（audit-147）", async () => {
  const stub = chainStub({ works: [{ fileId: "p/a.png" }] })
  const r = await media(stub.fetcher, "/images/generations", { model: "ddesign/Qwen-Image 2.0 (I2I)", prompt: "cat", n: 1 }, "sid=p3-2b")
  const body = await r.json()
  assert.equal(body.requested, 1)
  assert.equal(body.returned, 1)
  assert.equal(body.warning, undefined)
})

test("P3-4 外部参考图 404 → 400 invalid_request（确定性客户端错误，不当上游故障重试）（audit-147）", async () => {
  const plugin = await DDesignPlugin()
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    if (String(url).startsWith("https://cdn.example")) return new Response("gone", { status: 404 })
    return J(null)
  }
  try {
    const r = await media(null, "/images/generations", { model: "ddesign/标准图片模型 (I2I)", prompt: "cat", image: ["https://cdn.example/ref.png"] }, "sid=p3-4")
    assert.equal(r.status, 400)
    const body = await r.json()
    assert.equal(body.error.code, "MEDIA_FETCH_FAILED")
    assert.equal(body.error.type, "invalid_request_error")
  } finally {
    globalThis.fetch = realFetch
  }
})

test("P3-4 外部参考图 401 仍 502 kept（不摘账号，与既有测试同口径）（audit-147）", async () => {
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    if (String(url).startsWith("https://cdn.example")) return new Response("denied", { status: 401 })
    return J(null)
  }
  try {
    const r = await media(null, "/images/generations", { model: "ddesign/标准图片模型 (I2I)", prompt: "cat", image: ["https://cdn.example/ref.png"] }, "sid=p3-4b")
    assert.equal(r.status, 502)
    assert.equal(r.headers.get("x-magpie-sign-in"), "kept")
  } finally {
    globalThis.fetch = realFetch
  }
})

test("P3-1 confirm 失败：orphan_file_ids 暴露给宿主（audit-147）", async () => {
  const stub = chainStub({ confirmOk: false })
  await withOss(async () => {
    const r = await media(stub.fetcher, "/images/generations", { model: "ddesign/Qwen-Image 2.0 (I2I)", prompt: "cat", image: ["https://cdn.example/ref.png"] }, "sid=p3-1")
    assert.equal(r.status, 502)
    const body = await r.json()
    assert.deepEqual(body.error.orphan_file_ids, ["fid-1"], "confirm 失败的孤儿 fileId 须可见")
  })
})

test("P3-6 视频首帧+尾帧：params.refs 与顶层 refs 同口径（含尾帧）（audit-147）", async () => {
  const stub = chainStub({ works: [{ fileId: "p/v.mp4", videoCover: "p/c.jpg", videoBizInfo: { duration: 5 } }] })
  await withOss(async () => {
    const r = await media(stub.fetcher, "/videos/generations", { model: "ddesign/HappyWan (I2V) · 免费2次", prompt: "cat", first_frame_image: "https://cdn.example/first.png", last_frame_image: "https://cdn.example/last.png" }, "sid=p3-6")
    assert.equal(r.status, 200)
    const body = await r.json()
    assert.equal(body.params.refs, body.refs, "params.refs 须含尾帧，与顶层 refs 一致")
    assert.equal(body.refs, 2)
  })
})

test("P3-5 并发同 cookie 目录请求共享在途 Promise，只打一次（audit-147）", async () => {
  let calls = 0
  const fetcher = async () => { calls += 1; await new Promise((r) => setTimeout(r, 40)); return J([]) }
  const credential = { cookie: "sid=p3-5-dedupe", csrf: "c", fetcher }
  const [a, b] = await Promise.all([mediaDirectory(credential, {}), mediaDirectory(credential, {})])
  assert.equal(calls, 1, "并发两单共享在途目录请求，不得各打一次")
  assert.deepEqual(a, b)
})