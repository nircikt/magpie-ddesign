import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

import { DDesignPlugin } from "../index.mjs"
import { MEDIA_MODELS, TEXT_MODELS, apiIdOf } from "../src/models.mjs"

const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
const provider = manifest.magpie.providers.ddesign

test("清单字段齐全：宿主只读 magpie.icon 与 magpie.name", () => {
  assert.equal(manifest.name, "magpie-ddesign")
  assert.ok(manifest.magpie.icon.startsWith("data:image/"))
  assert.equal(provider.id, "ddesign")
  assert.equal(provider.website, "https://d.design")
  assert.ok(provider.icon.startsWith("data:image/"))
  assert.ok(provider.subscription)
})

test("入口只导出插件与 _internal，钩子齐全", async () => {
  const plugin = await DDesignPlugin()
  assert.equal(plugin.auth.provider, "ddesign")
  assert.equal(plugin.auth.methods.length, 2)
  assert.equal(typeof plugin.auth.loader, "function")
  assert.equal(typeof plugin.auth.usage, "function")
  assert.equal(typeof plugin.auth.checkin, "function")
  assert.equal(typeof plugin.auth.action, "function")
  assert.equal(typeof plugin.config, "function")
  assert.equal(typeof plugin.provider.models, "function")
})

test("纯反代：不注册任何 MCP 工具（tool 出口必须缺席）", async () => {
  const plugin = await DDesignPlugin()
  assert.equal(plugin.tool, undefined)
  assert.equal("tool" in plugin, false)
  // 注入 fetch 的实例也一样，不因 options 而多长出工具面
  const injected = await DDesignPlugin({}, { fetch: async () => new Response("{}") })
  assert.equal(injected.tool, undefined)
})

test("登录方式：浏览器 + 粘贴 Cookie，没有第三方浏览器名", async () => {
  const plugin = await DDesignPlugin()
  const labels = plugin.auth.methods.map((method) => method.label)
  assert.ok(labels.some((label) => label.includes("浏览器")))
  assert.ok(labels.some((label) => label.includes("Cookie")))
  for (const label of labels) assert.equal(/夸克|360|搜狗/i.test(label), false)
})

test("config 只注册实测可用的文本模型与全部媒体模型", async () => {
  const plugin = await DDesignPlugin()
  const config = {}
  await plugin.config(config)
  const models = config.provider.ddesign.models
  const available = TEXT_MODELS.filter((model) => model.available)
  assert.equal(Object.keys(models).length, available.length + MEDIA_MODELS.length)
  for (const model of available) assert.ok(models[model.apiId], `缺 ${model.apiId}`)
  for (const model of MEDIA_MODELS) assert.ok(models[model.id], `缺 ${model.id}`)
})

test("免费额度在模型展示名里标出来", async () => {
  const free = MEDIA_MODELS.filter((model) => model.free > 0)
  assert.ok(free.length >= 5)
  for (const model of free) assert.match(model.name, /免费\d次/)
})

test("免费标记进 config 与 provider.models 两处（宿主免费徽章读 free 字段）", async () => {
  const plugin = await DDesignPlugin()
  const config = {}
  await plugin.config(config)
  const entries = await plugin.provider.models()
  for (const model of MEDIA_MODELS) {
    assert.equal(config.provider.ddesign.models[model.id].free, model.free > 0, `config ${model.id}`)
    assert.equal(entries[model.id].free, model.free > 0, `models ${model.id}`)
  }
})

test("展示名与 apiId 双向可还原", () => {
  const media = MEDIA_MODELS.find((model) => model.id.includes("Qwen-Image"))
  assert.equal(apiIdOf(media.id), media.apiId)
  assert.equal(apiIdOf("qwen3.8-flash"), "qwen3.8-flash")
  assert.equal(apiIdOf("unknown-model"), "unknown-model")
})
