// 图片 / 视频生成请求处理（audit-24 D22/O10 从 auth.mjs 拆出）。
// 上传前按站点每模型规则拦截；建单后轮询失败不整单重发（TASK_PENDING + task_id）。

import { createHash } from "node:crypto"
import { DesignError } from "./http.mjs"
import { MEDIA_BY_API_ID, MEDIA_BY_ID, MEDIA_MODELS, TEXT_BY_API_ID, apiIdOf, bareModelName } from "./models.mjs"
import { createImage, createVideo, checkImageInput, checkVideoInput, specOf, waitForTask, mediaUploadLimits } from "./media.mjs"
import { sniffExt, uploadAssets } from "./asset.mjs"
import { fetcherOf } from "./fetch-impl.mjs"

const B64_MAX_BYTES = 32 * 1024 * 1024

function boolOf(value, fallback = false) {
  if (value == null || value === "") return fallback
  if (typeof value === "boolean") return value
  const text = String(value).trim().toLowerCase()
  if (["1", "true", "yes", "on"].includes(text)) return true
  if (["0", "false", "no", "off"].includes(text)) return false
  throw new DesignError("enableAudio / enableMultiShots 只接受 true 或 false", { code: "INVALID_REQUEST", status: 400 })
}

function responseFormatOf(body) {
  const value = String(body?.response_format ?? "").trim().toLowerCase()
  if (!value) return ""
  if (value !== "url" && value !== "b64_json") {
    throw new DesignError("response_format 只支持 url 或 b64_json", { code: "UNSUPPORTED_PARAM", status: 400 })
  }
  return value
}

async function downloadBytes(credential, url, signal) {
  if (!url) throw new DesignError("生成结果没有下载地址", { code: "EMPTY_MEDIA", status: 502 })
  const response = await fetcherOf(credential)(url, { signal })
  if (!response.ok) throw new DesignError(`下载生成结果失败：HTTP ${response.status}`, { code: "MEDIA_DOWNLOAD_FAILED", status: 502 })
  if (!response.body) {
    const buffer = Buffer.from(await response.arrayBuffer())
    if (buffer.byteLength > B64_MAX_BYTES) throw new DesignError("生成结果超过 32MB，无法 b64_json 返回", { code: "BAD_PAYLOAD", status: 502 })
    return buffer
  }
  const reader = response.body.getReader()
  const chunks = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (!value) continue
    total += value.byteLength ?? 0
    if (total > B64_MAX_BYTES) {
      await reader.cancel().catch(() => {})
      throw new DesignError("生成结果超过 32MB，无法 b64_json 返回", { code: "BAD_PAYLOAD", status: 502 })
    }
    chunks.push(Buffer.from(value))
  }
  return Buffer.concat(chunks)
}

async function mediaResult(works, extra = {}, { responseFormat = "", credential, signal } = {}) {
  if (String(responseFormat).toLowerCase() === "b64_json") {
    const data = []
    for (const item of works) {
      const bytes = await downloadBytes(credential, item.url, signal)
      data.push({
        b64_json: bytes.toString("base64"),
        ...(item.cover ? { cover_url: item.cover } : {}),
        ...(item.duration ? { duration: item.duration } : {}),
      })
    }
    return new Response(JSON.stringify({
      created: Math.floor(Date.now() / 1000),
      data,
      ...extra,
    }), { status: 200, headers: { "content-type": "application/json" } })
  }
  return new Response(JSON.stringify({
    created: Math.floor(Date.now() / 1000),
    data: works.map((item) => ({ url: item.url, ...(item.cover ? { cover_url: item.cover } : {}), ...(item.duration ? { duration: item.duration } : {}) })),
    ...extra,
  }), { status: 200, headers: { "content-type": "application/json" } })
}

/** 从请求体里收集参考素材：兼容 OpenAI 图片接口与本站习惯的字段名。
 *  {url} 对象统一归一化成 URL 字符串：firstMedia 取首帧时归一化成字符串，
 *  若参考列表里还是原始对象，filter 去重会比不相等，首帧图被重复当成额外参考。 */
export function refSourcesOf(body) {
  const normalize = (value) => {
    // 非二进制对象：只认 trim 后非空的字符串 url，{url:null}/{url:""}/{url:"   "}/{url:123}/{foo:1}
    // 一律归一为 null 交给 pick filter 丢掉——否则畸形对象穿透计数引发假 TOO_MANY_REFERENCES 或上传崩溃
    // （audit-127 P2-1）；空白 url 与 firstMedia 的 trim 跳过口径对齐（audit-129 P3-5）。
    if (value && typeof value === "object" && !(value instanceof Uint8Array) && !Buffer.isBuffer(value)) {
      const url = typeof value.url === "string" ? value.url.trim() : ""
      return url || null
    }
    // 裸字符串也 trim：空白串归一为 null，URL/base64/data-URL 两端空格不影响去重键
    return typeof value === "string" ? (value.trim() || null) : value
  }
  // 只放行合法形态：非空字符串（URL/base64/data-URL）与二进制（Buffer/Uint8Array）。
  // 裸数字/布尔/NaN 等非对象垃圾也要挡掉——normalize 只归一对象，旧 filter(item!=null&&item!=="")
  // 对 123/true 恒真，会穿透到 bytesOf/uploadAssets 崩溃或误传（audit-129 P3，P2-1 同类残留）
  const pick = (value) => (Array.isArray(value) ? value : value == null || value === "" ? [] : [value]).map(normalize).filter((item) => (typeof item === "string" && item !== "") || Buffer.isBuffer(item) || item instanceof Uint8Array)
  // 跨字段去重保序：OpenAI 风格客户端常把同一张图同时放 image 与 image_url，
  // 不去重的话上限 1 的模型假 400，上限内也重复上传两份素材（audit-109 P2-3）
  const dedupe = (list) => {
    const seen = new Set()
    const out = []
    for (const item of list) {
      // normalize 已把 {url} 归一化成字符串；二进制按内容指纹去重（同字节双写不重复上传）
      const key = typeof item === "string" ? item : Buffer.isBuffer(item) || item instanceof Uint8Array ? `buf:${createHash("sha256").update(item).digest("hex")}` : null
      if (key != null) {
        if (seen.has(key)) continue
        seen.add(key)
      }
      out.push(item)
    }
    return out
  }
  return {
    images: dedupe([...pick(body?.image), ...pick(body?.image_url), ...pick(body?.images), ...pick(body?.reference_images), ...pick(body?.init_image)]),
    videos: dedupe([...pick(body?.reference_videos), ...pick(body?.video), ...pick(body?.ref_video)]),
  }
}

/** 模型名是不是本站认识的：表内展示名、表内 apiId（可能自带 `/`）、站点自己的 32 位 publicId，
 *  或带「· 免费N次」后缀的展示名（与 specOf 的名字解析对齐，audit-109 P3-10）。 */
export function modelKnown(modelId) {
  const raw = bareModelName(modelId)
  if (!raw) return false
  const hit = (value) => MEDIA_BY_ID.has(value) || MEDIA_BY_API_ID.has(value) || TEXT_BY_API_ID.has(value)
  if (hit(raw)) return true
  // 宿主会加 `<provider>/` 前缀；但 apiId 自己也可能带 `/`（moonshot/kimi-k2.7-code），所以两种都试
  const bare = raw.replace(/^[^/]*\//, "")
  if (bare !== raw && hit(bare)) return true
  // 32 位 publicId 也必须真的是本站媒体目录里的 ID：任意 hex 放行会让过期/手写 ID
  // 白跑上游，最后只拿到 502；静态表未收录的新 ID 由 DDESIGN_DISCOVER 或更新表项处理。
  if (/^[0-9a-f]{32}$/i.test(bare)) return MEDIA_BY_API_ID.has(bare)
  return MEDIA_MODELS.some((item) => item.name === bare)
}

/** 打错的模型名立刻 404，别让它白跑一趟上游（实测要白等 36s 才拿到空回复）。 */
function modelNotFound(modelId) {
  return new Response(JSON.stringify({
    error: {
      type: "model_not_found",
      code: "MODEL_NOT_FOUND",
      message: `堆友没有「${modelId}」这个模型，可用模型见 /v1/models`,
    },
  }), { status: 404, headers: { "content-type": "application/json", "x-magpie-sign-in": "kept" } })
}

/** 宿主会把带图的请求改成 multipart（/images/edits），这里两种体都吃。 */
export async function parseMediaRequest(init) {
  const raw = init?.body
  let headerType = ""
  try {
    headerType = String(new Headers(init?.headers).get("content-type") ?? "")
  } catch {}
  if (raw == null) return { body: {}, files: [] }
  if (typeof raw === "string") {
    try { return { body: JSON.parse(raw), files: [] } } catch {}
    // urlencoded 字符串体（宿主/客户端偶尔用 form 编码）：JSON 解不开就按表单解，
    // 不能静默丢成 {} 再报「prompt 必填」（audit-109 P3-1）
    if (/urlencoded/i.test(headerType) || /^[^=&\s]+=[^&]*(&[^=&\s]+=[^&]*)*$/.test(raw)) {
      try {
        const form = new URLSearchParams(raw)
        const body = {}
        for (const key of new Set(form.keys())) {
          const values = form.getAll(key)
          body[key] = values.length > 1 ? values : values[0]
        }
        return { body, files: [] }
      } catch {}
    }
    return { body: {}, files: [] }
  }
  if (raw instanceof Uint8Array) {
    try { return { body: JSON.parse(new TextDecoder().decode(raw)), files: [] } } catch {}
  }
  try {
    // raw 已是 FormData 实例时不覆盖 content-type：让 Response 自生成 boundary，
    // 否则强制头与重序列化 boundary 不符 → undici 抛 → 静默吞成 {}（audit-123 P3-6）
    const isFormData = typeof FormData !== "undefined" && raw instanceof FormData
    const form = await new Response(raw, { headers: isFormData ? {} : { "content-type": headerType || "multipart/form-data" } }).formData()
    const pickStrings = (...names) => names.flatMap((name) => form.getAll(name)).filter((value) => typeof value === "string" && value)
    const strOf = (name) => {
      const value = form.get(name)
      return typeof value === "string" && value ? value : undefined
    }
    const files = [...form.getAll("image"), ...form.getAll("image[]"), ...form.getAll("images"), ...form.getAll("file"), ...form.getAll("video"), ...form.getAll("video[]")]
      .filter((value) => value && typeof value !== "string" && typeof value.arrayBuffer === "function")
    return {
      body: {
        prompt: strOf("prompt") ?? strOf("input"),
        model: strOf("model"),
        n: strOf("n"),
        size: strOf("size"),
        ratio: strOf("ratio"),
        clarity: strOf("clarity"),
        duration: strOf("duration"),
        seconds: strOf("seconds"),
        response_format: strOf("response_format"),
        mask: strOf("mask"),
        enableAudio: strOf("enableAudio") ?? strOf("enable_audio"),
        enableMultiShots: strOf("enableMultiShots") ?? strOf("enable_multi_shots"),
        image: pickStrings("image_url", "image_urls", "image", "images"),
        reference_images: pickStrings("reference_images"),
        // 视频接口字段：参考视频 / 显式首尾帧，字符串形态也要收（与 JSON 体同契约）
        reference_videos: pickStrings("reference_videos", "video", "ref_video"),
        first_frame_image: pickStrings("first_frame_image"),
        last_frame_image: pickStrings("last_frame_image"),
        last_frame_url: pickStrings("last_frame_url"),
      },
      files,
    }
  } catch {
    return { body: {}, files: [] }
  }
}

/** 把 multipart 里的文件转成上传层能吃的形式（字节 + 带扩展的文件名 + 图/视频类别）。 */
export async function filesToSources(files) {
  const out = []
  const seen = new Set()
  for (let index = 0; index < files.length; index += 1) {
    const file = files[index]
    if (!file?.arrayBuffer) continue
    const bytes = Buffer.from(await file.arrayBuffer())
    // 逐字节相同的文件去重，与 refSourcesOf 的二进制指纹去重同口径（audit-149 A5：multipart 曾重复上传）。
    const fingerprint = createHash("sha256").update(bytes).digest("hex")
    if (seen.has(fingerprint)) continue
    seen.add(fingerprint)
    const type = String(file.type ?? "")
    let ext = /png/i.test(type) ? "png" : /jpe?g/i.test(type) ? "jpg" : /webp/i.test(type) ? "webp" : /gif/i.test(type) ? "gif" : /mp4/i.test(type) ? "mp4" : /mov/i.test(type) ? "mov" : /webm/i.test(type) ? "webm" : ""
    // 未知 MIME 不能瞎兜底成 png：GIF 字节标成 image/png 传上去站点照样拒。
    if (!ext) ext = sniffExt(bytes)
    if (ext === "bin") throw new DesignError("参考素材类型无法识别，只支持图片（png/jpg/webp/gif/bmp/heic）或视频（mp4/mov/webm）", { code: "UNSUPPORTED_MEDIA", status: 400 })
    const name = file.name && /\.[a-z0-9]+$/i.test(file.name) ? file.name : `reference-${index + 1}.${ext}`
    const kind = /^(mp4|mov|webm|m4v)$/i.test(ext) || /^video\//i.test(type) ? "video" : "image"
    out.push({ bytes, name, kind })
  }
  return out
}

async function handleImage(credential, init) {
  const { body, files } = await parseMediaRequest(init)
  if (!body.prompt) return new Response(JSON.stringify({ error: { type: "invalid_request", message: "prompt 必填" } }), { status: 400, headers: { "content-type": "application/json" } })
  if (!modelKnown(body.model)) return modelNotFound(body.model ?? "(空)")
  if (body.mask) throw new DesignError("上游图片接口暂未公开 mask 字段，不能用 mask 局部重绘；请先不传 mask", { code: "UNSUPPORTED_PARAM", status: 400 })
  const responseFormat = responseFormatOf(body)
  if (body.n !== undefined && body.n !== null && body.n !== "" && Number(String(body.n).normalize("NFKC")) < 1) {
    return new Response(JSON.stringify({ error: { type: "invalid_request", message: "n 至少是 1" } }), { status: 400, headers: { "content-type": "application/json" } })
  }
  const apiId = apiIdOf(body.model ?? "")
  const { images } = refSourcesOf(body)
  const fileSources = await filesToSources(files)
  // 图片模型不接受视频参考：multipart 里混进的 mp4/mov 会被 filesToSources 标 kind:video，
  // 不能当图片上传下单（白传素材留孤儿 + 必失败的单），与视频链的 kind 分流对齐（audit-147 P2-1）。
  if (fileSources.some((item) => item.kind === "video")) {
    throw new DesignError("图片模型不接受视频参考素材，请改用视频模型", { code: "UNSUPPORTED_MEDIA", status: 400 })
  }
  const sources = [...images, ...fileSources]
  // 先把纯参数校验跑完再上传：prompt 超长/参考图超限的请求不该先把素材传到站点。
  checkImageInput({ apiId, model: body.model, prompt: body.prompt, refCount: sources.length })
  // 站点每模型自己的上传规则（格式/体积/张数）：上传前拦，避免先传后拒留孤儿（audit-24 D11/O2）。
  const limits = await mediaUploadLimits(credential, apiId, { signal: init?.signal })
  const imageCap = limits?.image?.maxCount
  if (Number.isFinite(imageCap) && sources.length > imageCap) {
    throw new DesignError(`这个模型最多 ${imageCap} 张参考图，收到 ${sources.length} 张`, { code: "TOO_MANY_REFERENCES", status: 400 })
  }
  const refs = sources.length ? await uploadAssets(credential, sources, { prefix: "ref", signal: init?.signal, accept: "image", limits }) : []
  const task = await createImage(credential, {
    apiId,
    model: String(body.model ?? ""),
    prompt: String(body.prompt),
    n: Number(String(body.n ?? 1).normalize("NFKC")),
    size: body.size,
    ratio: body.ratio,
    clarity: body.clarity,
    refs: refs.map((item) => item.fileId),
    signal: init?.signal,
  })
  const status = await waitForTask(credential, task.publicId, { intervalMs: 2000, timeoutMs: 600000, signal: init?.signal })
  // 请求张数与实回张数不符时如实标注，宿主/agent 可对账（可能少扣或多扣），不静默放行（audit-147 P3-2）。
  const returned = status.works.length
  const requested = task.params.count
  return await mediaResult(status.works, {
    cost: status.costPoint, params: task.params, refs: refs.length, requested, returned,
    ...(returned !== requested ? { warning: `请求 ${requested} 张，站点实际返回 ${returned} 张` } : {}),
  }, { responseFormat, credential, signal: init?.signal })
}

async function handleVideo(credential, init) {
  const { body, files } = await parseMediaRequest(init)
  if (!body.prompt) return new Response(JSON.stringify({ error: { type: "invalid_request", message: "prompt 必填" } }), { status: 400, headers: { "content-type": "application/json" } })
  if (!modelKnown(body.model)) return modelNotFound(body.model ?? "(空)")
  if (body.mask) throw new DesignError("视频接口不支持 mask", { code: "UNSUPPORTED_PARAM", status: 400 })
  const responseFormat = responseFormatOf(body)
  if (responseFormat === "b64_json") throw new DesignError("视频结果太大，不支持 b64_json；请使用 url", { code: "UNSUPPORTED_PARAM", status: 400 })
  const enableAudio = boolOf(body.enableAudio ?? body.enable_audio)
  const enableMultiShots = boolOf(body.enableMultiShots ?? body.enable_multi_shots)
  const apiId = apiIdOf(body.model ?? "")
  // D17：同一 publicId 同时属于 V2V 与 I2V 时，裸 id 无法确定规格，直接 400 要求带后缀（别静默落 V2V 规格）。
  const rawModel = bareModelName(body.model ?? "")
  if (/^[0-9a-f]{32}$/i.test(rawModel) && MEDIA_MODELS.filter((item) => item.kind === "video" && item.apiId === apiId).length > 1) {
    throw new DesignError("这个 publicId 同时对应 V2V 与 I2V 两种规格，请传带 (V2V) 或 (I2V) 后缀的展示名", { code: "AMBIGUOUS_MODEL", status: 400 })
  }
  const { images, videos } = refSourcesOf(body)
  const fileSources = await filesToSources(files)
  // multipart 里可能混着视频文件：按类别分流，视频文件进参考视频，不能当首帧/参考图。
  const imageFiles = fileSources.filter((item) => item.kind !== "video")
  const videoFiles = fileSources.filter((item) => item.kind === "video")
  // 宿主用 /images/edits 那种 multipart 体时，第一个图片文件默认当首帧——但只对支持首帧的模型。
  // V2V / firstFrame:false 的模型收的是参考图，把第一张图硬当首帧会 400 UNSUPPORTED_FIRST_FRAME。
  // 显式 first_frame_image 永远按首帧处理：模型不支持就该报错，而不是悄悄降级成参考图。
  // 注意不能写 `body.image ?? ...`：解析器会把缺省字段留成 `[]`，空数组是 truthy，`??` 不会短路。
  const spec = specOf(apiId, body.model)
  const firstFromFiles = imageFiles.length ? imageFiles[0] : null
  const explicitFirst = firstMedia(body.first_frame_image)
  const genericFirst = firstMedia(body.image, body.image_url, images[0], firstFromFiles)
  const firstSource = explicitFirst ?? (spec?.firstFrame === false ? null : genericFirst)
  const lastSource = firstMedia(body.last_frame_image, body.last_frame_url)
  const imageRest = images.filter((item) => item !== firstSource)
  const fileRest = firstSource && firstSource === firstFromFiles ? imageFiles.slice(1) : imageFiles
  const videoList = [...videos, ...videoFiles]
  // 上传前先校验首/尾帧、参考数量与 prompt，避免必失败的请求把素材传到站点。
  checkVideoInput({
    apiId,
    model: body.model,
    prompt: body.prompt,
    imageCount: imageRest.length + fileRest.length,
    videoCount: videoList.length,
    hasFirstFrame: Boolean(firstSource),
    hasLastFrame: Boolean(lastSource),
  })
  const limits = await mediaUploadLimits(credential, apiId, { signal: init?.signal })
  const imageCap = limits?.image?.maxCount
  const videoCap = limits?.video?.maxCount
  const imageTotal = imageRest.length + fileRest.length
  if (Number.isFinite(imageCap) && imageTotal > imageCap) {
    throw new DesignError(`这个模型最多 ${imageCap} 张参考图，收到 ${imageTotal} 张`, { code: "TOO_MANY_REFERENCES", status: 400 })
  }
  if (Number.isFinite(videoCap) && videoList.length > videoCap) {
    throw new DesignError(`这个模型最多 ${videoCap} 个参考视频，收到 ${videoList.length} 个`, { code: "TOO_MANY_REFERENCES", status: 400 })
  }
  const [first] = firstSource ? await uploadAssets(credential, [firstSource], { prefix: "first-frame", signal: init?.signal, accept: "image", limits }) : []
  const [last] = lastSource ? await uploadAssets(credential, [lastSource], { prefix: "last-frame", signal: init?.signal, accept: "image", limits }) : []
  const imageUploads = imageTotal ? await uploadAssets(credential, [...imageRest, ...fileRest], { prefix: "ref", signal: init?.signal, accept: "image", limits }) : []
  const videoUploads = videoList.length ? await uploadAssets(credential, videoList, { prefix: "ref-video", signal: init?.signal, accept: "video", limits }) : []
  const imageRefs = imageUploads.map((item) => item.fileId)
  const videoRefs = videoUploads.map((item) => item.fileId)
  const task = await createVideo(credential, {
    apiId,
    model: String(body.model ?? ""),
    prompt: String(body.prompt),
    duration: Number(String(body.duration ?? body.seconds ?? 5).normalize("NFKC")),
    size: body.size,
    ratio: body.ratio,
    clarity: body.clarity,
    refs: [...imageRefs, ...videoRefs],
    imageRefs,
    videoRefs,
    firstFrame: first?.fileId,
    lastFrame: last?.fileId,
    enableAudio,
    enableMultiShots,
    signal: init?.signal,
  })
  const status = await waitForTask(credential, task.publicId, { intervalMs: 3000, timeoutMs: 900000, signal: init?.signal })
  return await mediaResult(status.works, { cost: status.costPoint, params: task.params, refs: imageRefs.length + videoRefs.length + (first ? 1 : 0) + (last ? 1 : 0) }, { responseFormat, credential, signal: init?.signal })
}

/** 从一堆候选里取第一个真正有内容的素材：空字符串、空数组、`{}` 都算没有。 */
export function firstMedia(...candidates) {
  for (const item of candidates) {
    if (item == null) continue
    if (Array.isArray(item)) {
      const hit = firstMedia(...item)
      if (hit) return hit
      continue
    }
    if (typeof item === "string") {
      // 返回 trim 后串：与 refSourcesOf 的 trim 口径一致，否则带空格首帧去重键不等，
      // handleVideo 把单张合法首帧算成额外参考，refImageMax=0 的 I2V 模型假 400（audit-133 P2-2）。
      if (item.trim()) return item.trim()
      continue
    }
    if (typeof item === "object") {
      if (typeof item.url === "string" && item.url.trim()) return item.url.trim()
      if (item.bytes && item.bytes.length) return item
    }
  }
  return null
}

export { handleImage, handleVideo, modelNotFound }
