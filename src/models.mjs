// 堆友 D.DESIGN 模型表。
//
// 文本模型的 available 来自 2026-12-07 对 /api/agent/v1/models 的逐个真实调用：
// 上游报 CE-001（模型不存在）、CE-011（无权限）、PL-004（已下线）的不注册，
// 在 README 里单列，等上游开放后重新测一次即可。
// 图片/视频模型来自 /api/v1/aigc/model/listIntegrateModel/new 的公开目录，
// freeCount 就是站点自己给的免费额度次数（0 表示没有免费额度）。

export const TEXT_MODELS = [
  { apiId: "qwen3.8-flash", name: "qwen3.8-flash", context: 990998, output: 65536, reasoning: true, tools: true, vision: true, costIn: 0.15, costOut: 0.47, tag: "推荐", available: true },
  { apiId: "qwen3.8-max", name: "qwen3.8-max", context: 990998, output: 65536, reasoning: true, tools: true, vision: true, costIn: 0.15, costOut: 0.6, tag: "推荐", available: true },
  { apiId: "moonshot/kimi-k2.7-code", name: "moonshot/kimi-k2.7-code", context: 262144, output: 46384, reasoning: true, tools: true, vision: true, costIn: 0.15, costOut: 0.6, tag: "推荐", available: false },
  { apiId: "MiniMax/MiniMax-M3", name: "MiniMax/MiniMax-M3", context: 1000000, output: 524288, reasoning: true, tools: true, vision: true, costIn: 0.15, costOut: 0.6, tag: "推荐", available: false },
  { apiId: "gemini-3.5-flash", name: "gemini-3.5-flash", context: 1048576, output: 65536, reasoning: true, tools: true, vision: true, costIn: 0.15, costOut: 0.6, tag: "推荐", available: true },
  { apiId: "glm-5.2", name: "glm-5.2", context: 1000000, output: 128000, reasoning: true, tools: true, vision: false, costIn: 1.74, costOut: 3.48, tag: "上新", available: false },
  { apiId: "qwen3.7-plus", name: "qwen3.7-plus", context: 1000000, output: 64000, reasoning: true, tools: true, vision: true, costIn: 1.74, costOut: 3.48, tag: "上新", available: true },
  { apiId: "qwen3.7-max", name: "qwen3.7-max", context: 1000000, output: 64000, reasoning: true, tools: true, vision: false, costIn: 1.74, costOut: 3.48, tag: "上新", available: true },
  { apiId: "deepseek-v4-pro", name: "deepseek-v4-pro", context: 1000000, output: 384000, reasoning: true, tools: true, vision: false, costIn: 1.74, costOut: 3.48, tag: "上新", available: false },
  { apiId: "deepseek-v4-flash-0731", name: "deepseek-v4-flash-0731", context: 1050000, output: 384000, reasoning: true, tools: true, vision: false, costIn: 0.14, costOut: 0.28, tag: "上新", available: false },
  { apiId: "kimi-k2.6", name: "kimi-k2.6", context: 256000, output: 65500, reasoning: true, tools: true, vision: true, costIn: 0.14, costOut: 0.28, tag: "上新", available: false },
  { apiId: "gpt-5.6-terra", name: "gpt-5.6-terra", context: 1178000, output: 128000, reasoning: true, tools: true, vision: true, costIn: 10, costOut: 45, tag: "上新", available: true },
  { apiId: "gpt-5.6-luna", name: "gpt-5.6-luna", context: 1178000, output: 128000, reasoning: true, tools: true, vision: true, costIn: 10, costOut: 45, tag: "上新", available: true },
  { apiId: "gpt-5.6-sol", name: "gpt-5.6-sol", context: 1178000, output: 128000, reasoning: true, tools: true, vision: true, costIn: 10, costOut: 45, tag: "上新", available: true },
  { apiId: "gpt-5.5-0424-global", name: "gpt-5.5-0424-global", context: 1050000, output: 128000, reasoning: true, tools: true, vision: true, costIn: 10, costOut: 45, tag: "上新", available: true },
  { apiId: "claude-sonnet-5", name: "Claude Sonnet 5", context: 1000000, output: 64000, reasoning: true, tools: true, vision: true, costIn: 3, costOut: 15, tag: "推荐", available: false },
  { apiId: "bedrock/claude-sonnet-5", name: "Claude Sonnet 5 bedrock", context: 1000000, output: 64000, reasoning: true, tools: true, vision: true, costIn: 3, costOut: 15, tag: "推荐", available: false },
  { apiId: "vertex/claude-sonnet-5", name: "Claude Sonnet 5 vertex", context: 1000000, output: 64000, reasoning: true, tools: true, vision: true, costIn: 3, costOut: 15, tag: "推荐", available: false },
  { apiId: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", context: 1000000, output: 64000, reasoning: true, tools: true, vision: true, costIn: 3, costOut: 15, tag: "推荐", available: false },
  { apiId: "qwen3.6-plus", name: "Qwen 3.6 Plus", context: 262144, output: 32768, reasoning: false, tools: true, vision: true, costIn: 1, costOut: 4, tag: "推荐", available: true },
  { apiId: "qwen4-max", name: "qwen4-max", context: 990998, output: 65536, reasoning: true, tools: true, vision: true, costIn: 0.15, costOut: 0.6, tag: "推荐", available: true },
  { apiId: "claude_sonnet4_5", name: "Claude Sonnet 4.5", context: 200000, output: 64000, reasoning: true, tools: true, vision: true, costIn: 3, costOut: 15, tag: "", available: false },
  { apiId: "gemini-3-pro-preview", name: "Gemini 3 Pro", context: 256000, output: 65536, reasoning: true, tools: true, vision: true, costIn: 1.25, costOut: 10, tag: "预览", available: false },
  { apiId: "gpt-6.1-sol", name: "GPT-6.1 Sol", context: 1050000, output: 128000, reasoning: false, tools: true, vision: true, costIn: null, costOut: null, tag: "", available: true },
  { apiId: "deepseek-v4.1-flash-1017", name: "deepseek-v4.1-flash-1017", context: 1000000, output: 364000, reasoning: false, tools: true, vision: true, costIn: null, costOut: null, tag: "", available: false },
]

export const MEDIA_MODELS = [
  { id: "全新imageV2 (I2I)", name: "全新imageV2 (I2I)", apiId: "dec7eaea3e4111f18f2e00163e00a7ab", kind: "image", group: "I2I", free: 0, vip: true, desc: "使用模型用于生图" },
  { id: "标准图片模型 (I2I)", name: "标准图片模型 (I2I)", apiId: "d4967573501411f08f2e00163e00a7ab", kind: "image", group: "I2I", free: 0, vip: true, desc: "使用模型用于生图可自行出售生成的图片" },
  { id: "全能图片玩法 (I2I)", name: "全能图片玩法 (I2I)", apiId: "03871877c5d311f08f2e00163e00a7ab", kind: "image", group: "I2I", free: 0, vip: true, desc: "使用模型用于生图可自行出售生成的图片" },
  { id: "Seedream 5.0 pro (I2I)", name: "Seedream 5.0 pro (I2I)", apiId: "455bda95909611f18f2e00163e00a7ab", kind: "image", group: "I2I", free: 0, vip: true, desc: "使用模型用于生图可自行出售生成的图片" },
  { id: "Qwen-Image 2.0 (I2I)", name: "Qwen-Image 2.0 (I2I)", apiId: "49b1c59371d311f08f2e00163e00a7ab", kind: "image", group: "I2I", free: 0, vip: false, desc: "使用模型用于生图\n可自行出售生成的图片" },
  { id: "万相2.7-image (I2I)", name: "万相2.7-image (I2I)", apiId: "03871877c5d311f08f2e00163e00b999", kind: "image", group: "I2I", free: 0, vip: false, desc: "使用模型用于生图\n可自行出售生成的图片" },
  { id: "自由灵感模版 (I2I)", name: "自由灵感模版 (I2I)", apiId: "zi_you_ling_gan", kind: "image", group: "I2I", free: 0, vip: false, desc: "在底层模型基础上增加增益图片效果以达到更加精准稳定的效果" },
  { id: "Wan3.0 (V2V)", name: "Wan3.0 (V2V) · 免费2次", apiId: "c890f4b88f2811f18f2e00163e00a7ab", kind: "video", group: "V2V", free: 2, vip: false, desc: "使用模型用于生图\n可自行出售生成的图片" },
  { id: "HappyHorse 1.1 (V2V)", name: "HappyHorse 1.1 (V2V) · 免费2次", apiId: "532b5982430211f18f2e00163e00a7ab123", kind: "video", group: "V2V", free: 2, vip: false, desc: "" },
  { id: "MiniMax H3 (V2V)", name: "MiniMax H3 (V2V)", apiId: "9b4c0f6b90a311f18f2e00163e00a7ab", kind: "video", group: "V2V", free: 0, vip: false, desc: "使用模型用于生图\n可自行出售生成的图片" },
  { id: "Seedance 2.5 (V2V)", name: "Seedance 2.5 (V2V)", apiId: "f8f07d37946211f18f2e00163e00a7ab", kind: "video", group: "V2V", free: 0, vip: false, desc: "使用模型用于生图\n可自行出售生成的图片" },
  { id: "HappyHorse 1.0 (V2V)", name: "HappyHorse 1.0 (V2V) · 免费2次", apiId: "532b5982430211f18f2e00163e00a7ab", kind: "video", group: "V2V", free: 2, vip: false, desc: "" },
  { id: "Wan2.7 (V2V)", name: "Wan2.7 (V2V) · 免费2次", apiId: "03871877c5d311f08f2e00163e00a777", kind: "video", group: "V2V", free: 2, vip: false, desc: "使用模型用于生图\n可自行出售生成的图片" },
  { id: "Wan2.6 (V2V)", name: "Wan2.6 (V2V) · 免费2次", apiId: "03871877c5d311f08f2e00163e00a885", kind: "video", group: "V2V", free: 2, vip: false, desc: "使用模型用于生图\n可自行出售生成的图片" },
  { id: "Seedance 2.0 mini (V2V)", name: "Seedance 2.0 mini (V2V)", apiId: "202e0aa1742e11f18f2e00163e00a7ab", kind: "video", group: "V2V", free: 0, vip: false, desc: "使用模型用于生图" },
  { id: "Seedance 2.0 VIP (V2V)", name: "Seedance 2.0 VIP (V2V)", apiId: "03871877c5d311f08f2e00163e00a784", kind: "video", group: "V2V", free: 0, vip: false, desc: "使用模型用于生图\n可自行出售生成的图片" },
  { id: "可灵3.0 Omni (V2V)", name: "可灵3.0 Omni (V2V)", apiId: "03871877c5d311f08f2e00163e00a783", kind: "video", group: "V2V", free: 0, vip: false, desc: "使用模型用于生图\n可自行出售生成的图片" },
  { id: "精选视频模型-轻量版 (V2V)", name: "精选视频模型-轻量版 (V2V)", apiId: "ff490416898a11f18f2e00163e00a7ab", kind: "video", group: "V2V", free: 0, vip: false, desc: "使用模型用于生图" },
  { id: "精选视频模型 (V2V)", name: "精选视频模型 (V2V)", apiId: "ff7bcf77898a11f18f2e00163e00a7ab", kind: "video", group: "V2V", free: 0, vip: false, desc: "使用模型用于生图" },
  { id: "精选视频模型-增强版 (V2V)", name: "精选视频模型-增强版 (V2V)", apiId: "3963f468a05b11f18f2e00163e00a7ab", kind: "video", group: "V2V", free: 0, vip: false, desc: "使用模型用于生图\n可自行出售生成的图片" },
  { id: "Wan3.0 (I2V)", name: "Wan3.0 (I2V) · 免费2次", apiId: "c890f4b88f2811f18f2e00163e00a7ab", kind: "video", group: "I2V", free: 2, vip: false, desc: "使用模型用于生图\n可自行出售生成的图片" },
  { id: "HappyHorse 1.1 (I2V)", name: "HappyHorse 1.1 (I2V) · 免费2次", apiId: "532b5982430211f18f2e00163e00a7ab123", kind: "video", group: "I2V", free: 2, vip: false, desc: "" },
  { id: "MiniMax H3 (I2V)", name: "MiniMax H3 (I2V)", apiId: "9b4c0f6b90a311f18f2e00163e00a7ab", kind: "video", group: "I2V", free: 0, vip: false, desc: "使用模型用于生图\n可自行出售生成的图片" },
  { id: "Seedance 2.5 (I2V)", name: "Seedance 2.5 (I2V)", apiId: "f8f07d37946211f18f2e00163e00a7ab", kind: "video", group: "I2V", free: 0, vip: false, desc: "使用模型用于生图\n可自行出售生成的图片" },
  { id: "HappyHorse 1.0 (I2V)", name: "HappyHorse 1.0 (I2V) · 免费2次", apiId: "532b5982430211f18f2e00163e00a7ab", kind: "video", group: "I2V", free: 2, vip: false, desc: "" },
  { id: "Wan2.7 (I2V)", name: "Wan2.7 (I2V) · 免费2次", apiId: "03871877c5d311f08f2e00163e00a777", kind: "video", group: "I2V", free: 2, vip: false, desc: "使用模型用于生图\n可自行出售生成的图片" },
  { id: "Wan2.6 (I2V)", name: "Wan2.6 (I2V) · 免费2次", apiId: "03871877c5d311f08f2e00163e00a885", kind: "video", group: "I2V", free: 2, vip: false, desc: "使用模型用于生图\n可自行出售生成的图片" },
  { id: "Seedance 2.0 mini (I2V)", name: "Seedance 2.0 mini (I2V)", apiId: "202e0aa1742e11f18f2e00163e00a7ab", kind: "video", group: "I2V", free: 0, vip: false, desc: "使用模型用于生图" },
  { id: "Seedance 2.0 VIP (I2V)", name: "Seedance 2.0 VIP (I2V)", apiId: "03871877c5d311f08f2e00163e00a784", kind: "video", group: "I2V", free: 0, vip: false, desc: "使用模型用于生图\n可自行出售生成的图片" },
  { id: "可灵3.0 Omni (I2V)", name: "可灵3.0 Omni (I2V)", apiId: "03871877c5d311f08f2e00163e00a783", kind: "video", group: "I2V", free: 0, vip: false, desc: "使用模型用于生图\n可自行出售生成的图片" },
  { id: "可灵3.0 (I2V)", name: "可灵3.0 (I2V)", apiId: "03871877c5d311f08f2e00163e00a782", kind: "video", group: "I2V", free: 0, vip: false, desc: "使用模型用于生图\n可自行出售生成的图片" },
  { id: "可灵3.0 Turbo (I2V)", name: "可灵3.0 Turbo (I2V)", apiId: "103aebd9742f11f18f2e00163e00a7ab", kind: "video", group: "I2V", free: 0, vip: false, desc: "使用模型用于生图" },
  { id: "可灵2.5 (I2V)", name: "可灵2.5 (I2V)", apiId: "03871877c5d311f08f2e00163e00a985", kind: "video", group: "I2V", free: 0, vip: false, desc: "使用模型用于生图\n可自行出售生成的图片" },
  { id: "海螺2.3 (I2V)", name: "海螺2.3 (I2V)", apiId: "03871877c5d311f08f2e00163e00a781", kind: "video", group: "I2V", free: 0, vip: false, desc: "使用模型用于生图\n可自行出售生成的图片" },
  { id: "精选视频模型-轻量版 (I2V)", name: "精选视频模型-轻量版 (I2V)", apiId: "ff490416898a11f18f2e00163e00a7ab", kind: "video", group: "I2V", free: 0, vip: false, desc: "使用模型用于生图" },
  { id: "精选视频模型 (I2V)", name: "精选视频模型 (I2V)", apiId: "ff7bcf77898a11f18f2e00163e00a7ab", kind: "video", group: "I2V", free: 0, vip: false, desc: "使用模型用于生图" },
  { id: "精选视频模型-增强版 (I2V)", name: "精选视频模型-增强版 (I2V)", apiId: "3963f468a05b11f18f2e00163e00a7ab", kind: "video", group: "I2V", free: 0, vip: false, desc: "使用模型用于生图\n可自行出售生成的图片" },
]

// 站内目录用 publicId 作为生成任务的 modelId；同一个 publicId 会同时出现在 V2V 与 I2V，
// 这里只留第一条，生成时按 body.model 的展示名决定分组。
export const MEDIA_BY_ID = new Map(MEDIA_MODELS.map((model) => [model.id, model]))

export const MEDIA_BY_API_ID = (() => {
  const map = new Map()
  for (const model of MEDIA_MODELS) if (!map.has(model.apiId)) map.set(model.apiId, model)
  return map
})()

export const TEXT_BY_API_ID = new Map(TEXT_MODELS.map((model) => [model.apiId, model]))

/** 把模型展示名、分组名、apiId 都还原成站内 apiId；找不到就原样返回（站点自己的 id 直接可用）。 */
export function apiIdOf(modelId) {
  const raw = String(modelId ?? "")
  if (MEDIA_BY_ID.has(raw)) return MEDIA_BY_ID.get(raw).apiId
  if (TEXT_BY_API_ID.has(raw)) return raw
  if (MEDIA_BY_API_ID.has(raw)) return raw
  return raw.includes("::") ? raw.split("::")[0] : raw
}

/** 文本模型的展示名（同名就用官方 label）。 */
export function textModelEntries() {
  return TEXT_MODELS.filter((model) => model.available)
}
