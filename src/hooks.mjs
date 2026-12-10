// provider 声明：把可用的文本模型与图片/视频模型一次性注册给 magpie。
//
// 只注册实测能调的模型：站点目录里挂着但上游报「模型不存在 / 没有权限 / 已下线」的，
// 注册了只会让 agent 反复失败。清单见 README 的「暂不可用」一节，上游放开后改 models.mjs 即可。
//
// 契约（magpie 0.1.5560 实证）：
//   ① config().provider[id].models[*].modalities 是 { input: [...], output: [...] } 的**类别数组**，
//      类别只有 text / image / audio / video / pdf 五种，用到哪几类就写哪几类，两个键都要在。
//   ② provider.models()[*].capabilities.input / output 是**五个类别的布尔**，五行必须全写。
//   ③ 工具能力在 config 里叫 tool_call（下划线），在 provider.models 里叫 toolcall（无下划线），
//      两者不要互换。
//   ④ status 只有 "active" 被实证合法，媒体模型也用 "active"。
//   ⑤ limit.context 写 0/1 会被宿主当成坏值，媒体模型改用该模型自己的 promptMax
//      （图片 2000、视频 5000），limit.output 保持 1。

import { AGENT_BASE, PROVIDER, PROVIDER_NAME, PROVIDER_WEBSITE } from "./context.mjs"
import { MEDIA_MODELS, TEXT_MODELS } from "./models.mjs"

const SDK = "@ai-sdk/openai-compatible"

/** 媒体模型的提示词上限：站点约束里带 promptMax，兜底按 kind 给 2000 / 5000。 */
function promptMaxOf(model) {
  const fallback = model.kind === "image" ? 2000 : 5000
  const value = Number(model.promptMax)
  return Number.isFinite(value) && value > 0 ? value : fallback
}

/** 媒体模型能接收的输入类别：视频模型多一类 video（站点视频参考支持上传视频）。 */
function mediaModalities(model) {
  const isVideo = model.kind === "video"
  return {
    input: isVideo ? ["text", "image", "video"] : ["text", "image"],
    output: [isVideo ? "video" : "image"],
  }
}

/** provider.models 里媒体模型的五类布尔输入能力。 */
function mediaCapabilities(model) {
  const isVideo = model.kind === "video"
  return {
    input: { text: true, image: true, video: isVideo, audio: false, pdf: false },
    output: { text: false, image: !isVideo, video: isVideo, audio: false, pdf: false },
  }
}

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
        limit: { context: promptMaxOf(model), output: 1 },
        modalities: mediaModalities(model),
        attachment: true,
        reasoning: false,
        tool_call: false,
        // 站点自己声明的免费次数（freeCount>0）才标 free；判据是厂商声明，不是倍率为 0。
        free: model.free > 0,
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
        // 动态目录顶层也要写 toolcall：只写 capabilities.toolcall 在部分宿主路径下静默为假（BUG #148 同款）
        toolcall: model.tools,
        capabilities: {
          reasoning: model.reasoning,
          attachment: model.vision,
          toolcall: model.tools,
          input: { text: true, image: model.vision, audio: false, video: false, pdf: false },
          output: { text: true, image: false, video: false, audio: false, pdf: false },
        },
        limit: { context: Math.max(1, model.context), output: Math.max(1, model.output) },
      }
    }
    for (const model of MEDIA_MODELS) {
      const capabilities = mediaCapabilities(model)
      entries[model.id] = {
        id: model.id,
        name: model.name,
        apiId: model.apiId,
        api: { id: model.apiId, url: AGENT_BASE, npm: SDK },
        status: "active",
        free: model.free > 0,
        toolcall: false,
        capabilities: {
          reasoning: false,
          attachment: true,
          toolcall: false,
          input: capabilities.input,
          output: capabilities.output,
        },
        limit: { context: promptMaxOf(model), output: 1 },
      }
    }
    return entries
  }
}
