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
