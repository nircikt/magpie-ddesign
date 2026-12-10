import test from "node:test"
import assert from "node:assert/strict"

import { assertMediaName, extOf, mimeOf, ossAuthorization, ossUrl, bytesOf, sniffExt, uploadAsset } from "../src/asset.mjs"
import { pickClarity, pickCount, pickDuration, pickRatio } from "../src/media.mjs"

const BUCKET = "demo-bucket"
const KEY = "production/user/u 1/a.png"

test("OSS 签名包含 STS 头与资源路径", () => {
  const withToken = ossAuthorization({
    method: "PUT",
    contentType: "image/png",
    date: "Thu, 10 Dec 2026 13:30:00 GMT",
    securityToken: "sts-token",
    bucket: BUCKET,
    key: "path/to/file.png",
    accessKeyId: "AK",
    accessKeySecret: "SK",
  })
  assert.match(withToken, /^OSS AK:[A-Za-z0-9+/=]+$/)
  const withoutToken = ossAuthorization({
    method: "PUT",
    contentType: "image/png",
    date: "Thu, 10 Dec 2026 13:30:00 GMT",
    bucket: BUCKET,
    key: "path/to/file.png",
    accessKeyId: "AK",
    accessKeySecret: "SK",
  })
  assert.notEqual(withToken, withoutToken)
})

test("ossUrl 逐段编码 key", () => {
  assert.equal(
    ossUrl({ bucket: BUCKET, region: "oss-cn-beijing", key: KEY }),
    `https://${BUCKET}.oss-cn-beijing.aliyuncs.com/production/user/u%201/a.png`,
  )
})

test("extOf/mimeOf 覆盖图片与视频", () => {
  assert.equal(extOf("a.PNG"), "png")
  assert.equal(extOf("noext", "image/jpeg"), "jpg")
  assert.equal(extOf("x.mp4"), "mp4")
  assert.equal(mimeOf("webp"), "image/webp")
  assert.equal(mimeOf("mov"), "video/quicktime")
})

test("assertMediaName 拒绝非图片/视频", () => {
  assert.equal(assertMediaName("ref-1.png"), "ref-1.png")
  assert.equal(assertMediaName("clip.mov"), "clip.mov")
  assert.throws(() => assertMediaName("probe-check.txt"), /只支持上传图片/)
})

test("bytesOf 支持 data URL 与裸 base64", async () => {
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
  const fromData = await bytesOf(`data:image/png;base64,${png}`)
  assert.equal(fromData.mime, "image/png")
  assert.ok(fromData.bytes.length > 50)
  assert.deepEqual([...fromData.bytes.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47])
  const raw = await bytesOf(png)
  assert.equal(raw.bytes.length, fromData.bytes.length)
  await assert.rejects(() => bytesOf("not-a-media"), /只支持 http/)
})

test("裸 base64 参考图按 magic bytes 补扩展名，不再被当成 .bin 拒掉", async () => {
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
  assert.equal(sniffExt(Buffer.from(png, "base64")), "png")
  // GIF/BMP 也在站点接受范围，裸 base64 同样要认得
  assert.equal(sniffExt(Buffer.from("GIF89a" + "\0".repeat(10))), "gif")
  assert.equal(sniffExt(Buffer.concat([Buffer.from("BM"), Buffer.alloc(20)])), "bmp")
  const original = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    const target = String(url)
    if (target.includes("assetCreate")) {
      return new Response(JSON.stringify({ success: true, data: { fileId: "file-1", accessKeyId: "ak", accessKeySecret: "sk", bucket: "bucket", region: "oss-cn-beijing", key: "key.png", stsToken: "sts" } }), { status: 200 })
    }
    if (target.includes("assetConfirm")) {
      return new Response(JSON.stringify({ success: true, data: { fileId: "production/user/ref.png", url: "https://cdn.example/ref.png" } }), { status: 200 })
    }
    throw new Error(`unexpected fetch ${target}`)
  }
  try {
    const result = await uploadAsset({ cookie: "sid=test", csrf: "csrf" }, png, {
      fileName: "reference-1",
      fetcher: async () => ({ status: 200, ok: true }),
    })
    assert.match(result.name, /\.png$/)
    assert.equal(result.fileId, "production/user/ref.png")
  } finally {
    globalThis.fetch = original
  }
})

test("pickRatio 在允许值里选最接近的比例", () => {
  assert.equal(pickRatio(["16_9", "1_1", "9_16"], "4_3"), "1_1")
  assert.equal(pickRatio(["16_9", "1_1"], "1_1"), "1_1")
  assert.equal(pickRatio([], "4_3"), "4_3")
  assert.equal(pickRatio(["2_3"], "16_9"), "2_3")
})

test("pickClarity 在允许值里选最接近的档位", () => {
  assert.equal(pickClarity(["1K", "2K"], "4K"), "2K")
  assert.equal(pickClarity(["2K"], "1K"), "2K")
  assert.equal(pickClarity(["480P", "720P", "1080P"], "1080P"), "1080P")
  assert.equal(pickClarity([], "4K"), "4K")
})

test("pickCount 夹到允许的张数", () => {
  assert.equal(pickCount([1], 4), 1)
  assert.equal(pickCount([1, 2, 3, 4], 3), 3)
  assert.equal(pickCount([1, 2, 3, 4], 2), 2)
  assert.equal(pickCount([], 9), 4)
})

test("pickDuration 取不超过目标的最大允许时长", () => {
  assert.equal(pickDuration([5, 10], 8), 5)
  assert.equal(pickDuration([5, 10], 12), 10)
  assert.equal(pickDuration([], 60), 30)
})
