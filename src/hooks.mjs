// provider 声明：把可用的文本模型与图片/视频模型一次性注册给 magpie。
//
// 只注册实测能调的模型：站点目录里挂着但上游报「模型不存在 / 没有权限 / 已下线」的，
// 注册了只会让 agent 反复失败（2026-12-20 对 13 个候选逐个 1-token 复测仍全部不可调）。
// 清单见 README 的「暂不可用」一节；上游放开后可改 models.mjs，或开 DDESIGN_DISCOVER=1 让插件探测后自动并入。
//
// 动态目录（audit-24 O1）：provider.models 会用实时 /models 刷新「已验证可用」模型的元数据
// （上下文/输出/工具/视觉/推理）并用媒体目录刷新免费次数/VIP/提示词上限；任何失败都回退静态表。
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

import { AGENT_BASE, PROVIDER, PROVIDER_NAME, PROVIDER_WEBSITE, ECONOMY_INPUT_TOKENS, ECONOMY_OUTPUT_TOKENS } from "./context.mjs"
import { MEDIA_MODELS, TEXT_MODELS } from "./models.mjs"
import { readCredential } from "./credential.mjs"
import { withFetcher } from "./fetch-impl.mjs"
import { liveTextCatalog, enrichTextModels, discoverTextModels, mediaEnrichment } from "./catalog.mjs"

const SDK = "@ai-sdk/openai-compatible"

/** 媒体模型的提示词上限：站点约束里带 promptMax，兜底按 kind 给 2000 / 5000。 */
function promptMaxOf(model) {
  const fallback = model.kind === "image" ? 2000 : 5000
  const value = Number(model.promptMax)
  return Number.isFinite(value) && value > 0 ? value : fallback
}

/** 展示名：VIP 且没有免费次数的模型加「· VIP」后缀（宿主列表一眼可辨）；id 不变，名字解析会剥后缀。 */
function displayNameOf(model) {
  return model.vip && !(model.free > 0) ? `${model.name} · VIP` : model.name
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

/** 文本模型的对外 limit：经济档渠道单次请求只有约 64K token 预算（输入+输出），
 *  上报真实 99 万/105 万会让宿主把上下文压到接近上限、再要 65K~128K 输出，请求必被上游拒。
 *  这里按经济档预算收敛；上游若放开客户端选模，改这两个常量即可恢复。 */
function textLimitOf(model) {
  return {
    context: Math.max(1, Math.min(model.context, ECONOMY_INPUT_TOKENS)),
    output: Math.max(1, Math.min(model.output, ECONOMY_OUTPUT_TOKENS)),
  }
}

function moneyOf(value) {
  if (value == null || value === "") return null
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

function costOf(model) {
  const input = moneyOf(model.costIn)
  const output = moneyOf(model.costOut)
  if (input == null && output == null) return null
  return { ...(input != null ? { input } : {}), ...(output != null ? { output } : {}) }
}

/** 宿主 provider test 的选模提示：优先已验证的文本模型，避免默认撞到免费视频模型。 */
function testPicks() {
  const available = textModels().map((model) => model.apiId)
  const preferred = ["qwen4-max", "gpt-6.1-sol"].filter((id) => available.includes(id))
  return preferred.length ? preferred : available.slice(0, 2)
}

/** 文本模型输入类别：按静态 vision 与动态 videoInput（live inputModalities）生成。 */
function textInputModalities(model) {
  const input = ["text"]
  if (model.vision) input.push("image")
  if (model.videoInput) input.push("video")
  return input
}

export function configHook() {
  return async (config) => {
    config.provider ??= {}
    const existing = config.provider[PROVIDER] ?? {}
    const models = {}
    for (const model of textModels()) {
      const limit = textLimitOf(model)
      models[model.apiId] = {
        name: model.name,
        limit,
        modalities: { input: textInputModalities(model), output: ["text"] },
        attachment: model.vision,
        reasoning: model.reasoning,
        tool_call: model.tools,
        ...(costOf(model) ? { cost: costOf(model) } : {}),
      }
    }
    for (const model of MEDIA_MODELS) {
      models[model.id] = {
        name: displayNameOf(model),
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
      testPicks: existing.testPicks ?? testPicks(),
      models: { ...models, ...(existing.models ?? {}) },
    }
  }
}

/** 动态刷新：全部 best-effort，任何失败都退回静态表，绝不让模型列表变空。 */
async function refreshCatalog(fetcher, ctx) {
  const fallback = { text: textModels(), media: MEDIA_MODELS }
  try {
    const auth = typeof ctx?.auth === "function" ? await ctx.auth() : ctx?.auth
    const credential = withFetcher(readCredential(auth ?? {}), fetcher)
    if (!credential.cookie) return fallback
    const [live, mediaMap, discovered] = await Promise.all([
      liveTextCatalog(credential).catch(() => null),
      mediaEnrichment(credential).catch(() => new Map()),
      discoverTextModels(credential).catch(() => []),
    ])
    let text = live ? enrichTextModels(live) : textModels()
    if (Array.isArray(discovered) && discovered.length) text = [...text, ...discovered]
    const media = MEDIA_MODELS.map((model) => {
      const extra = mediaMap?.get(model.apiId)
      if (!extra) return model
      return {
        ...model,
        free: extra.free ?? model.free,
        vip: extra.vip ?? model.vip,
        promptMax: extra.promptMax ?? model.promptMax,
      }
    })
    return { text, media }
  } catch {
    return fallback
  }
}

export function modelsHook(fetcher = null) {
  return async (_provider, ctx) => {
    const { text, media } = await refreshCatalog(fetcher, ctx)
    const entries = {}
    for (const model of text) {
      const limit = textLimitOf(model)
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
          input: { text: true, image: model.vision, audio: false, video: Boolean(model.videoInput), pdf: false },
          output: { text: true, image: false, video: false, audio: false, pdf: false },
        },
        limit,
        ...(costOf(model) ? { cost: costOf(model) } : {}),
      }
    }
    for (const model of media) {
      const capabilities = mediaCapabilities(model)
      entries[model.id] = {
        id: model.id,
        name: displayNameOf(model),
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
