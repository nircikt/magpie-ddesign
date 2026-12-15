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
