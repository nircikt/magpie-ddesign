import test from "node:test"
import assert from "node:assert/strict"
import { createHmac } from "node:crypto"
import net from "node:net"

import { assertMediaName, extOf, mimeOf, ossAuthorization, ossPut, ossUrl, bytesOf, sniffExt, uploadAsset } from "../src/asset.mjs"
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
  // .m4v 也是接受的参考视频：MIME 不能落 octet-stream（audit-117 P3-4）
  assert.equal(mimeOf("m4v"), "video/mp4")
})

test("WebM EBML 裸字节认成 webm；extOf 补 webm/gif/bmp MIME（audit-141 P3-6）", () => {
  const ebml = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x1f])
  assert.equal(sniffExt(ebml), "webm", "无 MIME 的 webm 不得落 bin 被 UNSUPPORTED_MEDIA 拒（与错误文案支持 webm 矛盾）")
  assert.equal(extOf("noext", "video/webm"), "webm")
  assert.equal(extOf("noext", "image/gif"), "gif")
  assert.equal(extOf("noext", "image/bmp"), "bmp")
})

test("STS 凭证不全 → ASSET_CREATE_FAILED，不泄漏 Node 内部 TypeError（audit-141 P3-5）", async () => {
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
  const original = globalThis.fetch
  globalThis.fetch = async (url) => {
    const target = String(url)
    // 缺 accessKeySecret：旧版会在 ossAuthorization 的 createHmac 抛 ERR_INVALID_ARG_TYPE
    if (target.includes("assetCreate")) return new Response(JSON.stringify({ success: true, data: { fileId: "f1", accessKeyId: "ak", bucket: "b", region: "r", key: "k.png" } }), { status: 200 })
    throw new Error(`unexpected ${target}`)
  }
  try {
    await assert.rejects(
      () => uploadAsset({ cookie: "sid=t", csrf: "c" }, png, { fileName: "r-1", fetcher: async () => ({ status: 200, ok: true }) }),
      (e) => e.code === "ASSET_CREATE_FAILED",
    )
  } finally { globalThis.fetch = original }
})

test("OSS 直传 403 → 502 ASSET_UPLOAD_FAILED，不误报模型 permission_error（audit-141 P3-5）", async () => {
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
  const original = globalThis.fetch
  globalThis.fetch = async (url) => {
    const target = String(url)
    if (target.includes("assetCreate")) return new Response(JSON.stringify({ success: true, data: { fileId: "f1", accessKeyId: "ak", accessKeySecret: "sk", bucket: "b", region: "r", key: "k.png", stsToken: "s" } }), { status: 200 })
    throw new Error(`unexpected ${target}`)
  }
  try {
    await assert.rejects(
      () => uploadAsset({ cookie: "sid=t", csrf: "c" }, png, { fileName: "r-1", fetcher: async () => ({ status: 403, ok: false }) }),
      (e) => e.code === "ASSET_UPLOAD_FAILED" && e.status === 502,
    )
  } finally { globalThis.fetch = original }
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

test("HEIC/HEIF 的 ftyp 容器认成图片 heic，不再被当 mp4 视频上传", () => {
  const box = (brand) => Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftyp" + brand), Buffer.alloc(12)])
  for (const brand of ["heic", "heix", "mif1", "msf1", "hevc"]) {
    assert.equal(sniffExt(box(brand)), "heic", `ftyp ${brand} 必须是 heic`)
  }
  assert.equal(sniffExt(box("qt  ")), "mov")
  assert.equal(sniffExt(box("isom")), "mp4")
  assert.equal(extOf("", "image/heic"), "heic")
  assert.equal(mimeOf("heic"), "image/heic")
})

test("OSS V1 签名值对照规范重算：stringToSign 写错也能被发现", () => {
  const date = "Thu, 10 Dec 2026 13:30:00 GMT"
  const expected = (stringToSign) => "OSS AK:" + createHmac("sha1", "SK").update(stringToSign).digest("base64")
  // 规范：VERB\nContent-MD5\nContent-Type\nDate\nCanonicalizedOSSHeaders + CanonicalizedResource
  const withToken = ossAuthorization({ method: "PUT", contentType: "image/png", date, securityToken: "sts-token", bucket: "test-bucket", key: "path/to/file.png", accessKeyId: "AK", accessKeySecret: "SK" })
  assert.equal(withToken, expected(`PUT\n\nimage/png\n${date}\nx-oss-security-token:sts-token\n/test-bucket/path/to/file.png`))
  const withoutToken = ossAuthorization({ method: "PUT", contentType: "image/png", date, bucket: "test-bucket", key: "path/to/file.png", accessKeyId: "AK", accessKeySecret: "SK" })
  assert.equal(withoutToken, expected(`PUT\n\nimage/png\n${date}\n/test-bucket/path/to/file.png`))
})

test("截断/损坏的 base64 被拒，不再静默解出半张图（audit-109 P3-3）", async () => {
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
  // 4 字符整倍数截断：仍是合法 base64，靠 PNG IEND 收尾标记识破
  await assert.rejects(() => bytesOf(png.slice(0, -16)), /不完整或损坏/)
  await assert.rejects(() => bytesOf(`data:image/png;base64,${png.slice(0, -16)}`), /不完整或损坏/)
  // 错位截断：重编码比对识破
  await assert.rejects(() => bytesOf(png.slice(0, -15)), /不完整或损坏/)
  // 合法无 padding 的 base64 仍要接受
  const ok = await bytesOf(png.replace(/=+$/, ""))
  assert.ok(ok.bytes.length > 50)
})

test("data URL 带参数（charset 等）也认得（audit-109 P3-4）", async () => {
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
  const result = await bytesOf(`data:image/png;charset=utf-8;base64,${png}`)
  assert.equal(result.mime, "image/png")
  assert.deepEqual([...result.bytes.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47])
})

test("ossPut 连接建立阶段挂死也按超时兜住（audit-109 P3-5）", async () => {
  // 用本地 TCP 服务确定性地模拟「连接阶段挂死」：接受 TCP 但永不吐 TLS ServerHello，
  // secureConnect 永不触发，外层 guard 必须在 timeoutMs 兜住报 TIMEOUT。
  // 不再依赖公网不可路由 IP（10.255.255.1 的行为随主机网络栈/防火墙变化：有时静默丢包→TIMEOUT，
  // 有时主动断连→NETWORK，两者都是正确分类，但会让单测随环境红绿，第十三轮自检复现）。
  const server = net.createServer((sock) => { sock.on("error", () => {}) })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const port = server.address().port
  try {
    const started = Date.now()
    const error = await ossPut(`https://127.0.0.1:${port}/x`, {}, Buffer.from("x"), { timeoutMs: 300 }).catch((e) => e)
    assert.equal(error.code, "TIMEOUT")
    assert.ok(Date.now() - started < 3000, `外层计时器必须及时触发，实际 ${Date.now() - started}ms`)
  } finally {
    server.close()
  }
})

test("pickRatio 在允许值里选最接近的比例", () => {
  assert.equal(pickRatio(["16_9", "1_1", "9_16"], "4_3"), "1_1")
  assert.equal(pickRatio(["16_9", "1_1"], "1_1"), "1_1")
  assert.equal(pickRatio([], "4_3"), "4_3")
  assert.equal(pickRatio(["2_3"], "16_9"), "2_3")
})

test("pickRatio 归一 colon/slash/x 分隔符，竖屏不再静默反向成横屏（audit-129）", () => {
  const allowed = ["16_9", "9_16", "1_1"]
  assert.equal(pickRatio(allowed, "9:16"), "9_16", "colon 竖屏必须出竖屏")
  assert.equal(pickRatio(allowed, "9/16"), "9_16")
  assert.equal(pickRatio(allowed, "9x16"), "9_16")
  assert.equal(pickRatio(allowed, "16:9"), "16_9")
  assert.equal(pickRatio(allowed, "9_16"), "9_16", "下划线原样仍对")
  assert.equal(pickRatio([], "9:16"), "9_16", "无约束时归一后放行")
  assert.equal(pickRatio([], ""), "1_1", "空串回退默认而非 list[0]")
})

test("全角分隔符/数字 NFKC 归一：竖屏/档位/张数/时长不再静默给错（audit-133）", () => {
  const allowed = ["16_9", "9_16", "1_1"]
  assert.equal(pickRatio(allowed, "9：16"), "9_16", "全角冒号竖屏")
  assert.equal(pickRatio(allowed, "9／16"), "9_16", "全角斜杠")
  assert.equal(pickRatio(allowed, "9ｘ16"), "9_16", "全角小写 x")
  assert.equal(pickRatio(allowed, "9Ｘ16"), "9_16", "全角大写 X")
  assert.equal(pickRatio(allowed, "９：１６"), "9_16", "全角数字+全角冒号")
  assert.equal(pickClarity(["1K", "2K", "4K"], "２Ｋ"), "2K", "全角档位")
  assert.equal(pickClarity(["480P", "720P", "1080P"], "１０８０Ｐ"), "1080P")
  assert.equal(pickCount([1, 2, 4], "２"), 2, "全角张数")
  assert.equal(pickDuration([5, 10], "１０"), 10, "全角时长")
  // 半角与数字原样不受影响
  assert.equal(pickRatio(allowed, "9:16"), "9_16")
  assert.equal(pickCount([1, 2, 4], 2), 2)
  assert.equal(pickDuration([5, 10], 10), 10)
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

test("JPEG/PNG 尾部填充不误拒，截断仍拒（第七轮 + audit-111 P3-2）", async () => {
  const chunk = (type, data) => {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length)
    return Buffer.concat([len, Buffer.from(type, "ascii"), data, Buffer.alloc(4)])
  }
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", Buffer.alloc(13, 3)), chunk("IDAT", Buffer.alloc(40, 4)), chunk("IEND", Buffer.alloc(0))])
  const sos = Buffer.from([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00])
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8]), sos, Buffer.alloc(80, 1), Buffer.from([0xff, 0xd9])])
  const via = (mime, buf) => bytesOf(`data:${mime};base64,${buf.toString("base64")}`)
  assert.ok((await via("image/jpeg", jpeg)).bytes.length > 0)
  assert.ok((await via("image/jpeg", Buffer.concat([jpeg, Buffer.alloc(32, 0)]))).bytes.length > 0, "相机文件常见的尾部填充不应被当截断")
  assert.ok((await via("image/png", Buffer.concat([png, Buffer.alloc(16, 0)]))).bytes.length > 0)
  // motion photo 的 MP4 trailer 可达 MB 级：固定窗口会误拒，结构判定放行
  assert.ok((await via("image/jpeg", Buffer.concat([jpeg, Buffer.alloc(5000, 7)]))).bytes.length > 0, ">4KB trailer 不误拒")
  assert.ok((await via("image/png", Buffer.concat([png, Buffer.alloc(5000, 7)]))).bytes.length > 0)
  await assert.rejects(via("image/jpeg", jpeg.subarray(0, jpeg.length - 16)), /不完整或损坏/)
  await assert.rejects(via("image/png", png.subarray(0, png.length - 16)), /不完整或损坏/)
  // EXIF 缩略图自带 EOI：主图截断时不能拿缩略图的 EOI 冒充完整
  const thumb = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(10, 5), Buffer.from([0xff, 0xd9])])
  const app1Len = Buffer.alloc(2)
  app1Len.writeUInt16BE(thumb.length + 2)
  const truncatedMain = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.from([0xff, 0xe1]), app1Len, thumb, sos, Buffer.alloc(50, 6)])
  await assert.rejects(via("image/jpeg", truncatedMain), /不完整或损坏/, "缩略图 EOI 不算主图完整")
  assert.ok((await via("image/jpeg", Buffer.concat([truncatedMain, Buffer.from([0xff, 0xd9])]))).bytes.length > 0)
  // 缩略图自带 SOS+EOI：主图在主 SOS 前截断，lastIndexOf 会拿缩略图 SOS 冒充（第八轮）
  const thumbWithSos = Buffer.concat([Buffer.from([0xff, 0xd8]), sos, Buffer.alloc(20, 5), Buffer.from([0xff, 0xd9])])
  const app1SosLen = Buffer.alloc(2)
  app1SosLen.writeUInt16BE(thumbWithSos.length + 2)
  const preSosTruncated = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.from([0xff, 0xe1]), app1SosLen, thumbWithSos])
  await assert.rejects(via("image/jpeg", preSosTruncated), /不完整或损坏/, "缩略图 SOS 不算主图扫描起点")
  assert.ok((await via("image/jpeg", Buffer.concat([preSosTruncated, sos, Buffer.alloc(40, 7), Buffer.from([0xff, 0xd9])]))).bytes.length > 0, "补全主图后放行")
  // 标记前的填充字节 FF：奇数/偶数个连续 FF 都要重新对齐，不能把真标记当段长解析（第九轮）
  for (const fill of [Buffer.from([0xff, 0xff]), Buffer.from([0xff, 0xff, 0xff])]) {
    const filled = Buffer.concat([Buffer.from([0xff, 0xd8]), fill, sos, Buffer.alloc(10, 1), Buffer.from([0xff, 0xd9])])
    assert.ok((await via("image/jpeg", filled)).bytes.length > 0, `填充 ${fill.length} 字节后放行`)
  }
  // 超短 JPEG 也拦：2 字节纯 SOI / SOI+非FF 是最极端截断（audit-117 P3-3）
  await assert.rejects(via("image/jpeg", Buffer.from([0xff, 0xd8])), /不完整或损坏/)
  await assert.rejects(via("image/jpeg", Buffer.from([0xff, 0xd8, 0x00])), /不完整或损坏/)
})

test("sniffExt 认得 AVIF：不当 mp4 上传，走明确拒（audit-111 P3-4）", () => {
  const avif = Buffer.concat([Buffer.alloc(4), Buffer.from("ftypavif"), Buffer.alloc(16)])
  assert.equal(sniffExt(avif), "avif")
  const avis = Buffer.concat([Buffer.alloc(4), Buffer.from("ftypavis"), Buffer.alloc(16)])
  assert.equal(sniffExt(avis), "avif")
  assert.throws(() => assertMediaName("ref.avif"), /只支持上传/)
})

test("ossPut TLS 握手挂死受连接阶段计时器约束（第七轮）", async () => {
  // TCP 接受但永不讲 TLS：secureConnect 不触发，guard 必须按 timeoutMs 兜底
  const blackhole = net.createServer((sock) => { sock.on("error", () => {}) })
  await new Promise((resolve) => blackhole.listen(0, "127.0.0.1", resolve))
  const port = blackhole.address().port
  try {
    const started = Date.now()
    const error = await ossPut(`https://127.0.0.1:${port}/put`, {}, Buffer.from("x"), { timeoutMs: 300 }).catch((e) => e)
    assert.equal(error.code, "TIMEOUT")
    assert.ok(Date.now() - started < 1500, `握手挂死必须及时触发，实际 ${Date.now() - started}ms`)
  } finally {
    blackhole.close()
  }
})
