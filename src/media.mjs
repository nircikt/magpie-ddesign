// 图片 / 视频生成：走站点自己的 integrateGenerate，轮询 records/detail。
// 模型目录来自 /v1/aigc/model/listIntegrateModel/new，带尺寸约束（whConfig）。

import { API } from "./context.mjs"
import { DesignError, request } from "./http.mjs"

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

export function findMediaModel(groups, apiId) {
  for (const list of Object.values(groups ?? {})) {
    const found = (Array.isArray(list) ? list : []).find((model) => model.publicId === apiId || model.id === apiId)
    if (found) return found
  }
  return null
}

export async function createImage(credential, { apiId, prompt, n = 1, size, ratio, clarity, signal } = {}) {
  const groups = await listMediaModels(credential, { signal }).catch(() => null)
  const model = groups ? findMediaModel(groups, apiId) : null
  const parsed = parseSize(size)
  const chosenRatio = ratio ?? ratioOf(parsed) ?? "1_1"
  const chosenClarity = clarity ?? (parsed.width ? clarityOf(parsed) : "1K")
  const resolved = model ? resolveImageSize(model, { clarity: chosenClarity, ratio: chosenRatio }) : null
  const dims = parsed.width ? parsed : resolved ?? {}
  if (!dims.width) throw new DesignError("这个图片模型没有可用的尺寸约束，请传 size=1024x1024", { code: "MISSING_SIZE" })
  const data = await request(credential, API.generateImage, {
    method: "POST",
    body: {
      modelId: apiId,
      workType: "image",
      prompts: String(prompt),
      clarity: chosenClarity,
      ratio: chosenRatio,
      picNum: Math.max(1, Math.min(4, Number(n) || 1)),
      width: dims.width,
      height: dims.height,
      generateMode: "INTELLIGENT",
    },
    signal,
    retries: 0,
    timeoutMs: 60_000,
  })
  return { publicId: data?.publicId ?? null, raw: data }
}

export async function createVideo(credential, { apiId, prompt, duration = 5, size, ratio, clarity, signal } = {}) {
  const parsed = parseSize(size)
  const chosenRatio = ratio ?? ratioOf(parsed) ?? "16_9"
  const data = await request(credential, API.generateVideo, {
    method: "POST",
    body: {
      modelId: apiId,
      workType: "video",
      prompt: String(prompt),
      clarity: clarity ?? "720P",
      duration: Math.max(1, Math.min(30, Number(duration) || 5)),
      ratio: chosenRatio,
      videoGenerateType: "T2V",
      enableAudio: false,
      enableMultiShots: false,
      generateMode: "INTELLIGENT",
    },
    signal,
    retries: 0,
    timeoutMs: 60_000,
  })
  return { publicId: data?.publicId ?? null, raw: data }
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
