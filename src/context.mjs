import { providerManifest } from "./manifest.mjs"

const provider = providerManifest("ddesign")

export const PROVIDER = provider.id
export const PROVIDER_NAME = provider.name
export const PROVIDER_WEBSITE = provider.website
export const WEB_BASE = "https://d.design"
export const AGENT_BASE = `${WEB_BASE}/api/agent/v1`
export const LOGIN_URL = `${WEB_BASE}/`
export const ACTIVITY_URL = `${WEB_BASE}/activity/vip`
export const DAILY_CHECKIN_ACTION = "EVERYDAY_LOGIN"

// ── 渠道经济档（服务端选模）的单次请求预算 ────────────────────────────────
// 2026-12-25 实测（经济档实际模型 qwen3.8-max，maxContext 990998 / maxOutput 65536）：
//   `input_tokens + max_completion_tokens <= 65536`，否则 HTTP 200 回
//   「输入与输出 token 总上限超过限制」；`max_completion_tokens > 65536` 回
//   「max_completion_tokens 超过允许范围」；单条消息再大回「消息内容超过 token 上限」。
// 所以对宿主要如实上报这个小预算（否则宿主不会压缩上下文，发出去必被拒），
// 请求路径再按这个预算钳制输出参数兜底。
export const ECONOMY_TOTAL_TOKENS = 65_536
export const ECONOMY_INPUT_TOKENS = 57_344
export const ECONOMY_OUTPUT_TOKENS = 8_192

export const API = {
  user: "/api/user/getUser",
  point: "/api/point/getPoint",
  tasks: "/api/point/queryPointTaskNew",
  finishTask: "/api/point/finishTask",
  records: "/api/point/listPointRecord",
  recordsV2: "/api/point/queryPointRecords",
  consumption: "/api/v1/aigc/records/list",
  expiring: "/api/point/getExpiringBalance",
  recentPoint: "/api/point/getPointRecentPoint",
  mediaModels: "/api/v1/aigc/model/listIntegrateModel/new",
  generateImage: "/api/v1/aigc/records/integrateGenerate",
  generateVideo: "/api/v1/aigc/records/integrateGenerateVideo",
  taskDetail: "/api/v1/aigc/records/detail",
  generating: "/api/v1/aigc/records/listGenerating",
  // 参考素材上传（图片参考图 / 视频首尾帧）：create → OSS PUT → confirm
  assetCreate: "/api/asset/assetCreate",
  assetConfirm: "/api/asset/assetConfirm",
}
