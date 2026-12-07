// provider 声明：把可用的文本模型与图片/视频模型一次性注册给 magpie。
//
// 只注册实测能调的模型：站点目录里挂着但上游报「模型不存在 / 没有权限 / 已下线」的，
// 注册了只会让 agent 反复失败。清单见 README 的「暂不可用」一节，上游放开后改 models.mjs 即可。

import { AGENT_BASE, PROVIDER, PROVIDER_NAME, PROVIDER_WEBSITE } from "./context.mjs"
import { MEDIA_MODELS, TEXT_MODELS } from "./models.mjs"

const SDK = "@ai-sdk/openai-compatible"

function textModels() {
  return TEXT_MODELS.filter((model) => model.available)
}

export function configHook() {
  return async (config) => {
    config.provider ??= {}
    const existing = config.provider[PROVIDER] ?? {}
    const models = {}
    for (const model of textModels()) {
      models[model.apiId] = {
        name: model.name,
        limit: { context: Math.max(1, model.context), output: Math.max(1, model.output) },
        modalities: { input: model.vision ? ["text", "image"] : ["text"], output: ["text"] },
        attachment: model.vision,
        reasoning: model.reasoning,
        tool_call: model.tools,
      }
    }
    for (const model of MEDIA_MODELS) {
      models[model.id] = {
        name: model.name,
        limit: { context: 1, output: 1 },
        modalities: { input: ["text", "image"], output: [model.kind === "image" ? "image" : "video"] },
        attachment: true,
        reasoning: false,
        tool_call: false,
      }
    }
    config.provider[PROVIDER] = {
      ...existing,
      name: existing.name || PROVIDER_NAME,
      website: existing.website || PROVIDER_WEBSITE,
      npm: existing.npm || SDK,
      api: existing.api || AGENT_BASE,
      models: { ...models, ...(existing.models ?? {}) },
    }
  }
}

export function modelsHook() {
  return async () => {
    const entries = {}
    for (const model of textModels()) {
      entries[model.apiId] = {
        id: model.apiId,
        name: model.name,
        apiId: model.apiId,
        api: { id: model.apiId, url: AGENT_BASE, npm: SDK },
        status: "active",
        capabilities: {
          reasoning: model.reasoning,
          attachment: model.vision,
          toolcall: model.tools,
          input: { text: true, image: model.vision, audio: false, video: false, pdf: false },
          output: { text: true, image: false, video: false },
        },
        limit: { context: Math.max(1, model.context), output: Math.max(1, model.output) },
      }
    }
    for (const model of MEDIA_MODELS) {
      const isImage = model.kind === "image"
      entries[model.id] = {
        id: model.id,
        name: model.name,
        apiId: model.apiId,
        api: { id: model.apiId, url: AGENT_BASE, npm: SDK },
        status: "beta",
        capabilities: {
          reasoning: false,
          attachment: true,
          toolcall: false,
          input: { text: true, image: true, audio: false, video: false, pdf: false },
          output: { text: false, image: isImage, video: !isImage },
        },
        limit: { context: 1, output: 1 },
      }
    }
    return entries
  }
}
