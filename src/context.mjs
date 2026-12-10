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

// 任务列表里这些任务需要用户在站点上先完成动作（问卷、体验 Agent、认证），
// 插件只负责"把已经达成的奖励点掉"，不代做内容。
export const TASK_KIND_LABELS = {
  BASIC: "基础任务",
  EVERYDAY: "每日任务",
}

export const API = {
  user: "/api/user/getUser",
  userCheck: "/api/user/checkLogin",
  point: "/api/point/getPoint",
  pointDetail: "/api/point/getPointDetail",
  tasks: "/api/point/queryPointTaskNew",
  finishTask: "/api/point/finishTask",
  records: "/api/point/listPointRecord",
  memberRecords: "/api/point/listMemberPointRecord",
  expiring: "/api/point/getExpiringBalance",
  recentPoint: "/api/point/getPointRecentPoint",
  mediaModels: "/api/v1/aigc/model/listIntegrateModel/new",
  generateImage: "/api/v1/aigc/records/integrateGenerate",
  generateVideo: "/api/v1/aigc/records/integrateGenerateVideo",
  taskDetail: "/api/v1/aigc/records/detail",
  myRecords: "/api/v1/aigc/records/listMyRecord",
  generating: "/api/v1/aigc/records/listGenerating",
  // 参考素材上传（图片参考图 / 视频首尾帧）：create → OSS PUT → confirm
  assetCreate: "/api/asset/assetCreate",
  assetConfirm: "/api/asset/assetConfirm",
}
