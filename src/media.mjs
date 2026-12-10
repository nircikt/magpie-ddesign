// 图片 / 视频生成：走站点自己的 integrateGenerate，轮询 records/detail。
// 模型目录来自 /v1/aigc/model/listIntegrateModel/new，带尺寸约束（whConfig）。

import { API } from "./context.mjs"
import { DesignError, request } from "./http.mjs"
import { MEDIA_BY_API_ID, MEDIA_MODELS } from "./models.mjs"

export const IMAGE_RATIOS = ["16_9", "4_3", "3_2", "1_1", "2_3", "3_4", "9_16"]
export const IMAGE_CLARITIES = ["1K", "2K", "4K"]
export const VIDEO_CLARITIES = ["480P", "720P", "1080P"]

const FAILED_STATUS = ["FAIL", "FAILED", "TIMEOUT"]

/** 表格里常见的 size 写法 -> {width,height}；兼容 "1024x1024"、"1024*1024"、"1024X1024"。 */
export function parseSize(size) {
  const match = /^\s*(\d{2,5})\s*[x*X×]\s*(\d{2,5})\s*$/.exec(String(size ?? ""))
  return match ? { width: Number(match[1]), height: Number(match[2]) } : {}
}

/** 把 {width,height} 映射回站点接受的 clarity + ratio；对不上就用最接近的比例。 */
export function ratioOf({ width, height } = {}) {
  const w = Number(width)
  const h = Number(height)
  if (!w || !h) return null
  const target = w / h
  let best = null
  let bestDiff = Infinity
  for (const ratio of IMAGE_RATIOS) {
    const [a, b] = ratio.split("_").map(Number)
    const diff = Math.abs(a / b - target)
    if (diff < bestDiff) {
      bestDiff = diff
      best = ratio
    }
  }
  return best
}

export function clarityOf({ width, height } = {}) {
  const longest = Math.max(Number(width) || 0, Number(height) || 0)
  if (longest >= 3000) return "4K"
  if (longest >= 1800) return "2K"
  return "1K"
}

function constraintOf(model) {
  const raw = model?.modelConstraints?.[0] ?? model?.modelConstraints ?? model?.modelConstraint
  const parsed = typeof raw === "string" ? safeParse(raw) : raw
  const list = Array.isArray(parsed) ? parsed : [parsed]
  for (const entry of list) {
    const config = entry?.imageGenConstraint?.extra?.whConfig
    if (config) return config
  }
  return null
}

function safeParse(text) {
  try { return JSON.parse(text) } catch { return null }
}

export function resolveImageSize(model, { clarity = "1K", ratio = "1_1", hasReference = false } = {}) {
  const config = constraintOf(model)
  if (!config) return null
  const primary = hasReference ? "image" : "text"
  const secondary = hasReference ? "text" : "image"
  const table = config?.[primary]?.[clarity] ?? config?.[secondary]?.[clarity]
  const size = table?.[ratio]
  return size?.width && size?.height ? { width: size.width, height: size.height } : null
}

export function normalizeWorks(item) {
  const key = item?.fileWaterId || item?.fileId || null
  return {
    url: key ? (/^https?:\/\//.test(key) ? key : assetUrl(key)) : null,
    cover: item?.videoCover ? assetUrl(item.videoCover) : null,
    width: item?.width ?? null,
    height: item?.height ?? null,
    duration: item?.videoBizInfo?.duration ?? null,
    state: item?.state ?? null,
  }
}

export function assetUrl(key) {
  if (!key) return null
  if (/^https?:\/\//.test(key)) return key
  return `https://d.design/api/asset/preview?key=${encodeURIComponent(key)}&type=HD`
}

export function normalizeTask(record) {
  const works = (record?.worksItems ?? record?.results ?? []).map(normalizeWorks).filter((item) => item.url)
  const failed = record?.state === "FAILED" || FAILED_STATUS.includes(record?.status)
  return {
    publicId: record?.publicId ?? null,
    state: record?.state ?? null,
    status: record?.status ?? null,
    done: record?.state === "FINISHED" && record?.status === "SUCCEED",
    failed,
    costPoint: record?.costPoint ?? null,
    works,
  }
}

export async function listMediaModels(credential, { signal } = {}) {
  return request(credential, API.mediaModels, { method: "POST", body: { genType: "", pageNo: 1, pageSize: 200 }, signal })
}

// 目录是每张生成图都要用到的前置请求，缓存 5 分钟：连续出图不再每次多打一次全量目录。
const DIRECTORY_TTL_MS = 5 * 60_000
const directoryCache = new Map()

export async function mediaDirectory(credential, { signal, force = false } = {}) {
  const key = String(credential?.cookie ?? "").slice(-32)
  const hit = directoryCache.get(key)
  if (!force && hit && Date.now() - hit.at < DIRECTORY_TTL_MS) return hit.value
  const value = await listMediaModels(credential, { signal })
  directoryCache.set(key, { at: Date.now(), value })
  return value
}

/** 在厂商 allowedValues 里挑合法值；列表为空 = 厂商没限制，原样放行。 */
export function pickAllowed(allowed, wanted, fallback) {
  const list = Array.isArray(allowed) ? allowed.filter((item) => item != null && item !== "") : []
  if (!list.length) return wanted ?? fallback
  const text = String(wanted ?? "")
  if (list.includes(text)) return text
  return list.includes(fallback) ? fallback : list[0]
}

/** 比例：在合法值里找与目标比例最接近的那个。 */
export function pickRatio(allowed, wanted) {
  const list = Array.isArray(allowed) ? allowed : []
  if (!list.length) return wanted ?? "1_1"
  const text = String(wanted ?? "")
  if (list.includes(text)) return text
  const [tw, th] = text.split("_").map(Number)
  if (!tw || !th) return list[0]
  const target = tw / th
  let best = list[0]
  let diff = Infinity
  for (const item of list) {
    const [w, h] = String(item).split("_").map(Number)
    if (!w || !h) continue
    const delta = Math.abs(w / h - target)
    if (delta < diff) { diff = delta; best = item }
  }
  return best
}

const CLARITY_ORDER = ["480P", "720P", "1080P", "1K", "2K", "4K"]

/** 清晰度：在合法值里找数值最接近的（1K/2K/4K 与 480P/720P/1080P 各自成序列）。 */
export function pickClarity(allowed, wanted) {
  const list = Array.isArray(allowed) ? allowed.filter(Boolean) : []
  if (!list.length) return wanted ?? "1K"
  const text = String(wanted ?? "")
  if (list.includes(text)) return text
  const rank = (value) => CLARITY_ORDER.indexOf(String(value).toUpperCase())
  const target = rank(text)
  if (target < 0) return list[0]
  let best = list[0]
  let diff = Infinity
  for (const item of list) {
    const delta = Math.abs(rank(item) - target)
    if (delta < diff) { diff = delta; best = item }
  }
  return best
}

/** 张数：夹到厂商允许的集合里（Qwen-Image 允许 1-4，自由灵感 1/2/4/8）。 */
export function pickCount(allowed, wanted) {
  const list = (Array.isArray(allowed) ? allowed : []).map(Number).filter((n) => Number.isFinite(n) && n > 0)
  const value = Math.max(1, Number(wanted) || 1)
  if (!list.length) return Math.min(4, value)
  if (list.includes(value)) return value
  return list.reduce((best, item) => {
    const delta = Math.abs(item - value)
    const bestDelta = Math.abs(best - value)
    if (delta < bestDelta) return item
    if (delta === bestDelta && item > best) return item
    return best
  }, list[0])
}

/** 时长：夹到厂商允许的集合里，取不超过目标的最大值。 */
export function pickDuration(allowed, wanted, fallback = 5) {
  const list = (Array.isArray(allowed) ? allowed : []).map(Number).filter((n) => Number.isFinite(n) && n > 0)
  const value = Number(wanted) || fallback
  if (!list.length) return Math.max(1, Math.min(30, value))
  if (list.includes(value)) return value
  const lower = list.filter((item) => item <= value)
  return lower.length ? Math.max(...lower) : Math.min(...list)
}

export function findMediaModel(groups, apiId) {
  for (const list of Object.values(groups ?? {})) {
    const found = (Array.isArray(list) ? list : []).find((model) => model.publicId === apiId || model.id === apiId)
    if (found) return found
  }
  return null
}

/** 目录拿不到尺寸表时的兜底：按清晰度基准 + 比例推算，保证 width/height 与 clarity 不打架。 */
export function estimateSize(clarity, ratio) {
  const base = { "480P": 854, "720P": 1280, "1080P": 1920, "1K": 1024, "2K": 2048, "4K": 4096 }[String(clarity ?? "").toUpperCase()]
  if (!base) return null
  const [w, h] = String(ratio ?? "1_1").split("_").map(Number)
  if (!w || !h) return { width: base, height: base }
  const short = Math.round((base * Math.min(w, h)) / Math.max(w, h))
  return w >= h ? { width: base, height: short } : { width: short, height: base }
}

/** 按展示名精确定位表项：同一个 apiId 会同时有 I2V/V2V 两个变体，只能靠名字区分。 */
export function specOf(apiId, modelName) {
  const name = String(modelName ?? "")
  if (name) {
    const exact = MEDIA_MODELS.find((item) => item.name === name)
    if (exact) return exact
    const loose = MEDIA_MODELS.find((item) => item.apiId === apiId && name.includes(item.name))
    if (loose) return loose
  }
  return MEDIA_BY_API_ID.get(apiId) ?? null
}

/**
 * 出图。refs 是已上传的站内 fileId（参考图/图生图），走 picFiles 字段。
 * 尺寸、比例、清晰度、张数都按该模型自己的 allowedValues 纠偏，避免请求非法值被上游拒。
 */
export async function createImage(credential, { apiId, model, prompt, n = 1, size, ratio, clarity, refs = [], signal } = {}) {
  const spec = specOf(apiId, model)
  const groups = await mediaDirectory(credential, { signal }).catch(() => null)
  const modelMeta = groups ? findMediaModel(groups, apiId) : null
  const parsed = parseSize(size)
  const chosenRatio = pickRatio(spec?.ratios, ratio ?? ratioOf(parsed) ?? "1_1")
  const chosenClarity = pickClarity(spec?.resolutions, clarity ?? (parsed.width ? clarityOf(parsed) : "1K"))
  const count = pickCount(spec?.genCounts, n)
  const withRef = refs.length > 0
  const resolved = modelMeta ? resolveImageSize(modelMeta, { clarity: chosenClarity, ratio: chosenRatio, hasReference: withRef }) : null
  // 模型自己报了分辨率表就以它为准（标准图片模型只有 2K，传 4096 会被拒）
  const constrained = (spec?.resolutions?.length ?? 0) > 0
  const dims = resolved?.width
    ? resolved
    : constrained || !parsed.width
      ? estimateSize(chosenClarity, chosenRatio) ?? parsed
      : parsed
  if (!dims.width) throw new DesignError("这个图片模型没有可用的尺寸约束，请传 size=1024x1024", { code: "MISSING_SIZE" })
  const body = {
    modelId: apiId,
    workType: "image",
    prompts: String(prompt),
    clarity: chosenClarity,
    ratio: chosenRatio,
    picNum: count,
    width: dims.width,
    height: dims.height,
    generateMode: "INTELLIGENT",
  }
  if (withRef) body.picFiles = refs.map((fileId) => ({ fileId }))
  const data = await request(credential, API.generateImage, {
    method: "POST",
    body,
    signal,
    retries: 0,
    timeoutMs: 60_000,
  })
  return { publicId: data?.publicId ?? null, params: { ratio: chosenRatio, clarity: chosenClarity, count, width: dims.width, height: dims.height, refs: refs.length }, raw: data }
}

/**
 * 生成视频。firstFrame/lastFrame 是站内 fileId；refs 是同组的参考图/参考视频 fileId。
 * videoGenerateType 按模型分组（I2V / V2V），无素材的纯文生视频省略该字段（站点默认 T2V）。
 */
export async function createVideo(credential, { apiId, model, prompt, duration = 5, size, ratio, clarity, refs = [], firstFrame, lastFrame, signal } = {}) {
  const spec = specOf(apiId, model)
  const parsed = parseSize(size)
  const chosenRatio = pickRatio(spec?.ratios, ratio ?? ratioOf(parsed) ?? "16_9")
  const chosenClarity = pickClarity(spec?.resolutions, clarity ?? "720P")
  const chosenDuration = pickDuration(spec?.durations, duration, 5)
  const body = {
    modelId: apiId,
    workType: "video",
    prompt: String(prompt),
    clarity: chosenClarity,
    duration: chosenDuration,
    ratio: chosenRatio,
    enableAudio: false,
    enableMultiShots: false,
    generateMode: "INTELLIGENT",
  }
  const picFiles = []
  if (firstFrame) picFiles.push({ fileId: firstFrame })
  for (const fileId of refs) picFiles.push({ fileId })
  if (picFiles.length) body.picFiles = picFiles
  if (lastFrame) body.lastFrameFiles = [{ fileId: lastFrame }]
  const type = spec?.videoGenerateType ?? (picFiles.length ? "I2V" : null)
  if (type) body.videoGenerateType = type
  const data = await request(credential, API.generateVideo, {
    method: "POST",
    body,
    signal,
    retries: 0,
    timeoutMs: 60_000,
  })
  return { publicId: data?.publicId ?? null, params: { ratio: chosenRatio, clarity: chosenClarity, duration: chosenDuration, type: type ?? "T2V", refs: picFiles.length }, raw: data }
}

export async function taskDetail(credential, publicId, { signal } = {}) {
  const data = await request(credential, `${API.taskDetail}?publicId=${encodeURIComponent(publicId)}`, { signal })
  return normalizeTask(data)
}

export async function waitForTask(credential, publicId, { intervalMs = 2500, timeoutMs = 600_000, signal } = {}) {
  const started = Date.now()
  for (;;) {
    if (signal?.aborted) throw new DesignError("生成任务已取消", { code: "ABORTED" })
    const task = await taskDetail(credential, publicId, { signal })
    if (task.done) return task
    if (task.failed) throw new DesignError(`生成失败：${publicId}`, { code: "TASK_FAILED", payload: task })
    if (Date.now() - started > timeoutMs) throw new DesignError(`生成超时：${publicId}`, { code: "TASK_TIMEOUT", payload: task })
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
}
