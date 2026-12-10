import test from "node:test"
import assert from "node:assert/strict"

import { modelKnown } from "../src/auth.mjs"
import { MEDIA_MODELS, TEXT_MODELS } from "../src/models.mjs"

test("表内展示名与 apiId 都算已知", () => {
  for (const model of MEDIA_MODELS) {
    assert.equal(modelKnown(model.id), true, `媒体模型 ${model.id}`)
    assert.equal(modelKnown(model.apiId), true, `apiId ${model.apiId}`)
    assert.equal(modelKnown(`ddesign/${model.id}`), true, `带前缀 ${model.id}`)
  }
  for (const model of TEXT_MODELS) {
    assert.equal(modelKnown(model.apiId), true, `文本 ${model.apiId}`)
    assert.equal(modelKnown(`ddesign/${model.apiId}`), true, `文本带前缀 ${model.apiId}`)
  }
})

test("站点原生 32 位 publicId 也用", () => {
  assert.equal(modelKnown("03871877c5d311f08f2e00163e00a885"), true)
  assert.equal(modelKnown("ddesign/03871877c5d311f08f2e00163e00a885"), true)
})

test("打错的名字判成未知（不白打上游）", () => {
  assert.equal(modelKnown("ddesign/不存在模型"), false)
  assert.equal(modelKnown("不存在模型"), false)
  assert.equal(modelKnown("gpt-4o"), false)
  assert.equal(modelKnown(""), false)
  assert.equal(modelKnown(undefined), false)
})

test("带 :: 变体后缀的名字按主名判", () => {
  const model = MEDIA_MODELS[0]
  assert.equal(modelKnown(`${model.id}::extra`), true)
})
