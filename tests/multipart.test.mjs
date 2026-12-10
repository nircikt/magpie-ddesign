import test from "node:test"
import assert from "node:assert/strict"

import { filesToSources, parseMediaRequest } from "../src/auth.mjs"

async function multipartOf(build) {
  const form = new FormData()
  build(form)
  const response = new Response(form)
  const contentType = response.headers.get("content-type")
  const bytes = new Uint8Array(await response.arrayBuffer())
  return { bytes, contentType }
}

test("宿主把带图请求转成 multipart 时能解析出 prompt 与文件", async () => {
  const { bytes, contentType } = await multipartOf((form) => {
    form.set("prompt", "把猫画成水彩")
    form.set("model", "ddesign/标准图片模型 (I2I)")
    form.set("n", "1")
    form.append("image", new File([new Uint8Array([137, 80, 78, 71])], "cat.png", { type: "image/png" }))
  })
  const parsed = await parseMediaRequest({ body: bytes, headers: { "content-type": contentType } })
  assert.equal(parsed.body.prompt, "把猫画成水彩")
  assert.equal(parsed.body.model, "ddesign/标准图片模型 (I2I)")
  assert.equal(parsed.body.n, "1")
  assert.equal(parsed.files.length, 1)
  const sources = await filesToSources(parsed.files)
  assert.equal(sources.length, 1)
  assert.equal(sources[0].name, "cat.png")
  assert.equal(sources[0].bytes.length, 4)
})

test("没有文件名的 multipart 文件按 MIME 补扩展名", async () => {
  const { bytes, contentType } = await multipartOf((form) => {
    form.set("prompt", "猫")
    form.append("image", new File([new Uint8Array([1, 2, 3])], "image", { type: "image/jpeg" }))
  })
  const parsed = await parseMediaRequest({ body: bytes, headers: { "content-type": contentType } })
  const sources = await filesToSources(parsed.files)
  assert.equal(sources.length, 1)
  assert.match(sources[0].name, /\.jpg$/)
})

test("multipart 里 image / images 是字符串时也要保留为参考图", async () => {
  const { bytes, contentType } = await multipartOf((form) => {
    form.set("prompt", "猫")
    form.append("image", "https://cdn.example/cat.png")
    form.append("images", "data:image/png;base64,AAA")
  })
  const parsed = await parseMediaRequest({ body: bytes, headers: { "content-type": contentType } })
  assert.deepEqual(parsed.body.image, ["https://cdn.example/cat.png", "data:image/png;base64,AAA"])
  assert.equal(parsed.files.length, 0)
})

test("JSON 体仍然走 JSON 解析", async () => {
  const parsed = await parseMediaRequest({
    body: JSON.stringify({ prompt: "猫", model: "ddesign/标准图片模型 (I2I)", image: "data:image/png;base64,AAA" }),
    headers: { "content-type": "application/json" },
  })
  assert.equal(parsed.body.prompt, "猫")
  assert.equal(parsed.files.length, 0)
})

test("multipart 里没有 prompt 时不误判成有 prompt", async () => {
  const { bytes, contentType } = await multipartOf((form) => {
    form.append("image", new File([new Uint8Array([1])], "a.png", { type: "image/png" }))
  })
  const parsed = await parseMediaRequest({ body: bytes, headers: { "content-type": contentType } })
  assert.equal(parsed.body.prompt, undefined)
})

test("multipart 视频字段：参考视频字符串 / 显式首尾帧 / 视频文件都收", async () => {
  const { bytes, contentType } = await multipartOf((form) => {
    form.set("prompt", "猫")
    form.set("model", "ddesign/Wan3.0 (V2V)")
    form.append("reference_videos", "https://cdn.example/a.mp4")
    form.append("first_frame_image", "https://cdn.example/first.png")
    form.append("last_frame_image", "https://cdn.example/last.png")
    form.append("video", new File([new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112, 105, 115, 111, 109])], "a.mp4", { type: "video/mp4" }))
  })
  const parsed = await parseMediaRequest({ body: bytes, headers: { "content-type": contentType } })
  assert.deepEqual(parsed.body.reference_videos, ["https://cdn.example/a.mp4"])
  assert.deepEqual(parsed.body.first_frame_image, ["https://cdn.example/first.png"])
  assert.deepEqual(parsed.body.last_frame_image, ["https://cdn.example/last.png"])
  assert.equal(parsed.files.length, 1)
  const sources = await filesToSources(parsed.files)
  assert.equal(sources[0].kind, "video")
  assert.match(sources[0].name, /\.mp4$/)
})

test("未知 MIME 的文件按 magic bytes 定扩展名，认不出就拒（不再瞎兜底 png）", async () => {
  const gif = await multipartOf((form) => {
    form.set("prompt", "猫")
    form.append("image", new File([Buffer.from("GIF89a" + "\0".repeat(20))], "image", { type: "" }))
  })
  const parsedGif = await parseMediaRequest({ body: gif.bytes, headers: { "content-type": gif.contentType } })
  const gifSources = await filesToSources(parsedGif.files)
  assert.match(gifSources[0].name, /\.gif$/)
  assert.equal(gifSources[0].kind, "image")

  const junk = await multipartOf((form) => {
    form.set("prompt", "猫")
    form.append("image", new File([new Uint8Array([1, 2, 3, 4, 5])], "image", { type: "" }))
  })
  const parsedJunk = await parseMediaRequest({ body: junk.bytes, headers: { "content-type": junk.contentType } })
  await assert.rejects(filesToSources(parsedJunk.files), (error) => error.code === "UNSUPPORTED_MEDIA")
})
