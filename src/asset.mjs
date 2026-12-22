// 参考素材上传：站点的图片/视频参考、视频首帧/尾帧都要求传站内 fileId，
// 不是外部 URL。上传链路（与站点前端一致）：
//   1. POST /api/asset/assetCreate { fileName }  → { fileId, key, bucket, region, accessKeyId, accessKeySecret, stsToken }
//   2. PUT  https://<bucket>.<region>.aliyuncs.com/<key>  用 STS 临时凭证做 OSS V1 签名
//   3. POST /api/asset/assetConfirm { fileId }   → { fileId: "production/user/...png", url }
// 上传成功后把最终 fileId 交给生成接口（picFiles: [{fileId}]）。

import crypto from "node:crypto"
import https from "node:https"
import { API } from "./context.mjs"
import { DesignError, request } from "./http.mjs"
import { fetcherOf, fetchWith } from "./fetch-impl.mjs"

const IMAGE_EXT = /\.(png|jpe?g|webp|bmp|gif|heic)$/i
const VIDEO_EXT = /\.(mp4|mov|webm|m4v)$/i

export function extOf(name, mime) {
  const fromName = /\.([a-z0-9]+)$/i.exec(String(name ?? ""))?.[1]
  if (fromName) return fromName.toLowerCase()
  if (/png/i.test(String(mime ?? ""))) return "png"
  if (/jpe?g/i.test(String(mime ?? ""))) return "jpg"
  if (/webp/i.test(String(mime ?? ""))) return "webp"
  if (/mp4/i.test(String(mime ?? ""))) return "mp4"
  if (/mov/i.test(String(mime ?? ""))) return "mov"
  if (/heic|heif/i.test(String(mime ?? ""))) return "heic"
  if (/webm/i.test(String(mime ?? ""))) return "webm"
  if (/gif/i.test(String(mime ?? ""))) return "gif"
  if (/bmp/i.test(String(mime ?? ""))) return "bmp"
  return "bin"
}

export function mimeOf(ext) {
  switch (String(ext).toLowerCase()) {
    case "png": return "image/png"
    case "jpg":
    case "jpeg": return "image/jpeg"
    case "webp": return "image/webp"
    case "gif": return "image/gif"
    case "bmp": return "image/bmp"
    case "heic": return "image/heic"
    case "mp4": return "video/mp4"
    case "m4v": return "video/mp4"
    case "mov": return "video/quicktime"
    case "webm": return "video/webm"
    default: return "application/octet-stream"
  }
}

/** 裸 base64 没有文件名/MIME，只能看 magic bytes；否则会被当成 .bin 拒掉。 */
export function sniffExt(bytes) {
  const data = Buffer.from(bytes ?? [])
  if (data.length >= 8 && data[0] === 0x89 && data.toString("ascii", 1, 4) === "PNG") return "png"
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return "jpg"
  if (data.length >= 12 && data.toString("ascii", 0, 4) === "RIFF" && data.toString("ascii", 8, 12) === "WEBP") return "webp"
  if (data.length >= 12 && data.toString("ascii", 4, 8) === "ftyp") {
    const brand = data.toString("ascii", 8, 12)
    if (brand.startsWith("qt")) return "mov"
    // HEIC/HEIF 也是 ftyp 容器（heic/heix/hevc/hevx/mif1/msf1），是图片不是视频；
    // 不认出来会被当 mp4 上传成 video/mp4，站点按视频处理直接废掉这张参考图
    if (/^(heic|heix|hevc|hevx|mif1|msf1|heim|heis|hevm|hevs)/i.test(brand)) return "heic"
    // AVIF/AVIS 也是 HEIF 容器图片；站点不接受 avif，认出来走 UNSUPPORTED_MEDIA 明确拒，
    // 比当 mp4 上传成 video/mp4 让站点按视频处理强（audit-111 P3-4）
    if (/^(avif|avis)/i.test(brand)) return "avif"
    return "mp4"
  }
  // GIF/BMP 也在站点接受的图片类型里，裸 base64 同样要能认出来
  if (data.length >= 6 && data.toString("ascii", 0, 3) === "GIF") return "gif"
  if (data.length >= 2 && data[0] === 0x42 && data[1] === 0x4d) return "bmp"
  // WebM/MKV 是 EBML 容器（1A 45 DF A3）：无 MIME 的裸 base64 视频也要认出来，
  // 否则落 bin 被 UNSUPPORTED_MEDIA 拒，与错误文案「支持 webm」自相矛盾（audit-141 P3-6）。
  if (data.length >= 4 && data[0] === 0x1a && data[1] === 0x45 && data[2] === 0xdf && data[3] === 0xa3) return "webm"
  return "bin"
}

/** 站点只接受图片/视频素材；其他类型在 assetCreate 前就拦掉，省一次 400。 */
export function assertMediaName(fileName) {
  const name = String(fileName ?? "")
  if (!IMAGE_EXT.test(name) && !VIDEO_EXT.test(name)) {
    throw new DesignError("只支持上传图片（png/jpg/webp/gif/bmp/heic）或视频（mp4/mov/webm/m4v）作为参考", { code: "UNSUPPORTED_MEDIA" })
  }
  return name
}

/** OSS V1 签名（STS 凭证只需把 x-oss-security-token 放进 CanonicalizedOSSHeaders）。 */
export function ossAuthorization({ method = "PUT", contentType = "", date, securityToken = "", bucket, key, accessKeyId, accessKeySecret, contentMd5 = "" }) {
  const canonicalHeaders = securityToken ? `x-oss-security-token:${securityToken}\n` : ""
  const stringToSign = `${method}\n${contentMd5}\n${contentType}\n${date}\n${canonicalHeaders}/${bucket}/${key}`
  const signature = crypto.createHmac("sha1", accessKeySecret).update(stringToSign).digest("base64")
  return `OSS ${accessKeyId}:${signature}`
}

export function ossUrl({ bucket, region, key }) {
  return `https://${bucket}.${region}.aliyuncs.com/${String(key).split("/").map(encodeURIComponent).join("/")}`
}

/**
 * OSS 直传。刻意用 node:https 而不是 fetch：宿主环境带着 HTTPS_PROXY，
 * 走 fetch 会把直传请求塞进代理，代理对 aliyuncs 常把连接掐掉（实测 ECONNRESET）。
 */
export function ossPut(url, headers, body, { timeoutMs = 60_000, signal } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DesignError("素材上传已取消", { code: "ABORTED" }))
      return
    }
    const target = new URL(url)
    const payload = Buffer.isBuffer(body) ? body : Buffer.from(body)
    const request = https.request({
      hostname: target.hostname,
      port: target.port || 443,
      path: `${target.pathname}${target.search}`,
      method: "PUT",
      headers: { ...headers, "content-length": payload.length },
    }, (response) => {
      const chunks = []
      response.on("data", (chunk) => chunks.push(chunk))
      response.on("end", () => resolve({ status: response.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8").slice(0, 300) }))
      response.on("error", (error) => {
        reject(error instanceof DesignError ? error : new DesignError(`素材上传失败：${error.message}`, { code: "NETWORK", retryable: true }))
      })
      response.on("aborted", () => reject(new DesignError("素材上传被中断", { code: "NETWORK", retryable: true })))
    })
    const onAbort = () => request.destroy(new DesignError("素材上传已取消", { code: "ABORTED" }))
    signal?.addEventListener("abort", onAbort, { once: true })
    request.setTimeout(timeoutMs, () => request.destroy(new DesignError("素材上传超时", { code: "TIMEOUT", retryable: true })))
    // request.setTimeout 是「socket 连上之后」的 idle 语义，连接建立/TLS 握手挂死它管不到；
    // 外层计时器只兜连接阶段：握手完成即释放，传输中交回 idle 语义——
    // 总时长语义会把慢速上行的大文件在活跃传输中误杀（第七轮自检复现：90% 已传完被杀）
    const guard = setTimeout(() => request.destroy(new DesignError("素材上传超时", { code: "TIMEOUT", retryable: true })), timeoutMs)
    request.on("socket", (socket) => {
      const release = () => clearTimeout(guard)
      // 复用 keep-alive 连接时握手早已完成（connecting=false）；新连接必须等 secureConnect，
      // getProtocol() 在握手完成前也可能返回配置版本，不能单独当判据
      if (socket.encrypted && !socket.connecting && socket.getProtocol()) release()
      else socket.once("secureConnect", release)
    })
    request.on("error", (error) => {
      clearTimeout(guard)
      signal?.removeEventListener("abort", onAbort)
      reject(error instanceof DesignError ? error : new DesignError(`素材上传失败：${error.message}`, { code: "NETWORK", retryable: true }))
    })
    request.on("close", () => { clearTimeout(guard); signal?.removeEventListener("abort", onAbort) })
    request.end(payload)
  })
}

/** 参考素材体积上限：站点单文件最大 30MB（视频），留一倍余量；无上限读取会打爆宿主内存。 */
export const MEDIA_MAX_BYTES = 64 * 1024 * 1024

async function readCapped(response, maxBytes) {
  if (!response.body) {
    const buffer = Buffer.from(await response.arrayBuffer())
    if (buffer.length > maxBytes) throw new DesignError(`参考素材超过 ${Math.round(maxBytes / 1024 / 1024)}MB 上限`, { code: "UNSUPPORTED_MEDIA", status: 400 })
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
    if (total > maxBytes) {
      await reader.cancel().catch(() => {})
      throw new DesignError(`参考素材超过 ${Math.round(maxBytes / 1024 / 1024)}MB 上限`, { code: "UNSUPPORTED_MEDIA", status: 400 })
    }
    chunks.push(Buffer.from(value))
  }
  return Buffer.concat(chunks)
}

/** 从 URL / data URL / 裸 base64 取字节。 */
export async function bytesOf(source, { signal, timeoutMs = 30_000, httpFetch, maxBytes = MEDIA_MAX_BYTES } = {}) {
  if (source instanceof Uint8Array || Buffer.isBuffer(source)) return { bytes: Buffer.from(source), mime: "" }
  // {url} 对象与字符串 URL 同义（firstMedia 归一化前的原始形态也可能流到这里）
  if (source && typeof source === "object" && typeof source.url === "string") return bytesOf(source.url, { signal, timeoutMs, httpFetch, maxBytes })
  const text = String(source ?? "").trim()
  if (!text) throw new DesignError("参考素材为空", { code: "EMPTY_MEDIA" })
  const dataUrl = /^data:([^,]*?);base64,(.*)$/is.exec(text)
  // mime 取第一个参数前的部分：data:image/png;charset=utf-8;base64,… 也要认（audit-109 P3-4）
  if (dataUrl) {
    const bytes = assertNotTruncated(decodeBase64(dataUrl[2]))
    if (bytes.length > maxBytes) throw new DesignError(`参考素材超过 ${Math.round(maxBytes / 1024 / 1024)}MB 上限`, { code: "UNSUPPORTED_MEDIA", status: 400 })
    return { bytes, mime: dataUrl[1].split(";")[0].trim() }
  }
  if (/^https?:\/\//i.test(text)) {
    // 外部 CDN 挂死不能把生成请求永久挂起；外部 401/404 是素材问题，不是堆友登录态，
    // 所以错误不带外部 status（否则 errorResponse 原样保留 401，宿主会摘掉整个账号）。
    // 自己建 controller + ref 住的 setTimeout，不用 AbortSignal.timeout：后者的定时器是 unref 的，
    // 在 Node 22 上当 fetch 桩/连接不持有事件循环句柄时定时器永远不会触发，请求被永久挂起（CI Node 22 实测）。
    const timeout = new AbortController()
    const timer = setTimeout(() => timeout.abort(new DOMException("参考素材下载超时", "TimeoutError")), timeoutMs)
    const combined = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal
    try {
      let response
      try {
        response = await (httpFetch ?? fetchWith)(text, { signal: combined })
      } catch (error) {
        if (signal?.aborted) throw new DesignError("参考素材下载已取消", { code: "ABORTED" })
        if (error?.name === "TimeoutError" || timeout.signal.aborted) throw new DesignError(`参考素材下载超时（${Math.round(timeoutMs / 1000)} 秒）`, { code: "TIMEOUT", retryable: true })
        throw new DesignError(`参考素材下载失败：${String(error?.message ?? error)}`, { code: "NETWORK", retryable: true })
      }
      if (!response.ok) {
        const ext = response.status
        // 外部 4xx（除 401）是确定性客户端错误（坏链/过期/防盗链）→400 invalid_request，
        // 不让 agent 把永久坏链当上游故障反复重试；401 仍不带外部 status（避免宿主摘账号），
        // 5xx/超时维持上游故障语义（audit-147 P3-4）。
        const status = ext >= 400 && ext < 500 && ext !== 401 ? 400 : undefined
        throw new DesignError(`参考素材下载失败 ${ext}（外部链接可能过期或防盗链）`, { code: "MEDIA_FETCH_FAILED", status })
      }
      const declared = Number(response.headers.get("content-length"))
      if (Number.isFinite(declared) && declared > maxBytes) {
        await response.body?.cancel?.().catch(() => {})
        throw new DesignError(`参考素材超过 ${Math.round(maxBytes / 1024 / 1024)}MB 上限`, { code: "UNSUPPORTED_MEDIA", status: 400 })
      }
      let bytes
      try {
        bytes = await readCapped(response, maxBytes)
      } catch (error) {
        if (signal?.aborted) throw new DesignError("参考素材下载已取消", { code: "ABORTED" })
        if (error?.name === "TimeoutError" || error?.name === "AbortError" || timeout.signal.aborted) throw new DesignError(`参考素材下载超时（${Math.round(timeoutMs / 1000)} 秒）`, { code: "TIMEOUT", retryable: true })
        throw error
      }
      return { bytes, mime: String(response.headers.get("content-type") ?? "") }
    } finally {
      clearTimeout(timer)
    }
  }
  // 裸 base64（没有 data: 前缀）
  if (/^[A-Za-z0-9+/=\s]{64,}$/.test(text)) {
    const bytes = assertNotTruncated(decodeBase64(text))
    if (bytes.length > maxBytes) throw new DesignError(`参考素材超过 ${Math.round(maxBytes / 1024 / 1024)}MB 上限`, { code: "UNSUPPORTED_MEDIA", status: 400 })
    return { bytes, mime: "" }
  }
  throw new DesignError("参考素材只支持 http(s) URL、data URL 或 base64", { code: "EMPTY_MEDIA" })
}

/** Buffer.from 会静默忽略非法字符、错位的截断也能解出半张图；重编码比对（去 padding 后）挡住损坏。 */
function decodeBase64(text) {
  const clean = String(text ?? "").replace(/\s+/g, "")
  const bytes = Buffer.from(clean, "base64")
  const roundTrip = bytes.toString("base64").replace(/=+$/, "")
  const expected = clean.replace(/=+$/, "")
  if (!bytes.length || roundTrip !== expected) {
    throw new DesignError("参考素材的 base64 不完整或损坏", { code: "EMPTY_MEDIA" })
  }
  return bytes
}

/** 4 字符整倍数的截断仍是合法 base64，重编码比对查不出；用格式收尾标记兜底（PNG IEND / JPEG EOI）。
 *  按结构判定而非固定窗口：合法文件常带尾部填充/元数据（motion photo 的 MP4 trailer 可达 MB 级），
 *  钉死偏移或 4KB 窗口都会误拒（第七轮自检 + audit-111 P3-2）。截断必然破坏结构，检测不受影响。 */
function assertNotTruncated(bytes) {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes.toString("ascii", 1, 4) === "PNG") {
    // 走 chunk 链找 IEND：IEND 后允许任意 trailing 元数据；截断走不到 IEND
    let off = 8
    let found = false
    while (off + 12 <= bytes.length) {
      const len = bytes.readUInt32BE(off)
      if (bytes.toString("ascii", off + 4, off + 8) === "IEND") { found = true; break }
      if (len > bytes.length - off - 12) break
      off += 12 + len
    }
    if (!found) throw new DesignError("参考素材的 base64 不完整或损坏", { code: "EMPTY_MEDIA" })
  } else if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    // 门槛放宽到只认 SOI：2 字节 FFD8 / FFD8+非FF 是最极端截断，也要拦（audit-117 P3-3）
    // 走主标记链并跳过 APPn/COM 段载荷：EXIF 缩略图自带 SOS/EOI，lastIndexOf 会把缩略图标记
    // 当主图的——主图在主 SOS 前截断时假阴放行（第八轮自检复现）。
    // SOS 之后是熵编码数据，FF 必被字节填充，FFD9 只可能是真 EOI；MP4 trailer 在 EOI 之后不影响。
    let off = 2
    let eoi = -1
    let sos = -1
    while (off + 2 <= bytes.length) {
      if (bytes[off] !== 0xff) break
      const marker = bytes[off + 1]
      if (marker === 0xd9) { eoi = off; break }
      if (marker === 0xda) { sos = off; break }
      // 填充字节 FF 只跳 1 格重新对齐（奇数个连续 FF 后跟真标记时，跳 2 格会把标记当段长解析）；
      // TEM/RSTn 是真独立标记，跳 2 格
      if (marker === 0xff) { off += 1; continue }
      if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { off += 2; continue }
      if (off + 4 > bytes.length) break
      off += 2 + bytes.readUInt16BE(off + 2)
    }
    if (eoi < 0 && sos >= 0) eoi = bytes.indexOf(Buffer.from([0xff, 0xd9]), sos)
    if (eoi < 0) throw new DesignError("参考素材的 base64 不完整或损坏", { code: "EMPTY_MEDIA" })
  }
  return bytes
}

/**
 * 上传一份参考素材，返回站内 fileId。
 * @returns {Promise<{fileId:string, url?:string, name:string}>}
 */
export async function uploadAsset(credential, source, { fileName, signal, fetcher, accept = "any", limits = null } = {}) {
  const { bytes, mime } = await bytesOf(source, { signal, httpFetch: fetcherOf(credential) })
  if (!bytes.length) throw new DesignError("参考素材为空", { code: "EMPTY_MEDIA" })
  const sniffed = sniffExt(bytes)
  // AVIF 站点拒收：嗅探认出 avif 时优先于文件名扩展名拒收（audit-149 A4：带 .png 名曾穿透上传链）。
  if (sniffed === "avif") throw new DesignError("站点不接受 AVIF 参考素材，请改用 png/jpg/webp", { code: "UNSUPPORTED_MEDIA", status: 400 })
  const namedExt = extOf(fileName, mime)
  const ext = namedExt === "bin" ? sniffed : namedExt
  // 按真实字节类别判图/视频：图片模型拒收视频参考，URL/base64 与 multipart 同口径（audit-149 A2）。
  const isVideo = /^(mp4|mov|webm|m4v)$/i.test(sniffed) || /^video\//i.test(mime)
  if (accept === "image" && isVideo) throw new DesignError("图片模型不接受视频参考素材，请改用视频模型", { code: "UNSUPPORTED_MEDIA", status: 400 })
  if (accept === "video" && !isVideo) throw new DesignError("视频参考必须是视频素材（mp4/mov/webm）", { code: "UNSUPPORTED_MEDIA", status: 400 })
  // 站点每模型自己的上传规则（formats / maxSizeMb）：在 assetCreate 之前拦，避免先传后拒留孤儿。
  const rule = accept === "video" ? limits?.video : limits?.image
  if (rule) {
    if (Array.isArray(rule.formats) && rule.formats.length && !rule.formats.includes(String(ext).toLowerCase())) {
      throw new DesignError(`这个模型只接受 ${rule.formats.join("/")} 格式的参考素材，收到 .${ext}`, { code: "UNSUPPORTED_MEDIA", status: 400 })
    }
    if (Number.isFinite(rule.maxSizeMb) && rule.maxSizeMb > 0 && bytes.length > rule.maxSizeMb * 1024 * 1024) {
      throw new DesignError(`这个模型的参考素材单个不超过 ${rule.maxSizeMb}MB，收到 ${(bytes.length / 1024 / 1024).toFixed(1)}MB`, { code: "UNSUPPORTED_MEDIA", status: 400 })
    }
  }
  const name = assertMediaName(fileName && /\.[a-z0-9]+$/i.test(fileName) ? fileName : `reference-${Date.now()}.${ext}`)
  const contentType = mime && mime !== "application/octet-stream" ? mime : mimeOf(ext)

  // 建单/确认都是 POST：重发会重复建单（站点会留一堆空素材），只发一次
  const created = await request(credential, API.assetCreate, { method: "POST", body: { fileName: name }, signal, retries: 0 })
  const fileId = created?.fileId
  const granted = created?.accessKeyId
  // STS 凭证必须齐全：缺 accessKeySecret 会让 ossAuthorization 的 createHmac 抛
  // ERR_INVALID_ARG_TYPE，把 Node 内部报文透给 agent；缺 bucket/region/key 同理（audit-141 P3-5）。
  if (!fileId || !granted || !created?.accessKeySecret || !created?.bucket || !created?.region || !created?.key) {
    throw new DesignError("素材创建失败：站点没有返回完整上传凭证", { code: "ASSET_CREATE_FAILED", payload: created })
  }

  const date = new Date().toUTCString()
  const authorization = ossAuthorization({
    method: "PUT",
    contentType,
    date,
    securityToken: created.stsToken ?? "",
    bucket: created.bucket,
    key: created.key,
    accessKeyId: created.accessKeyId,
    accessKeySecret: created.accessKeySecret,
  })
  const put = fetcher
    ? await fetcher(ossUrl({ bucket: created.bucket, region: created.region, key: created.key }), {
      method: "PUT",
      headers: { date, "content-type": contentType, ...(created.stsToken ? { "x-oss-security-token": created.stsToken } : {}), authorization },
      body: bytes,
      signal,
    }).then((response) => ({ status: response.status, ok: response.ok }))
    : await ossPut(ossUrl({ bucket: created.bucket, region: created.region, key: created.key }), { date, "content-type": contentType, ...(created.stsToken ? { "x-oss-security-token": created.stsToken } : {}), authorization }, bytes, { signal })
  if (!(put.status >= 200 && put.status < 300)) {
    // OSS 直传失败是上传基础设施故障，不是模型/账号权限：不保留厂商 403/4xx 语义
    // （否则 errorResponse 把 OSS 403 映成 permission_error kept，agent 误判模型无权限），
    // 统一 502 upstream_error，仅 5xx 可重试（audit-141 P3-5）。
    throw new DesignError(`素材上传失败 ${put.status}`, { code: "ASSET_UPLOAD_FAILED", status: 502, retryable: put.status >= 500 })
  }

  // confirm 失败时站点已留有素材（无删除端点）：把 fileId 带进错误 payload，便于排查/手工清理
  let confirmed
  try {
    confirmed = await request(credential, API.assetConfirm, { method: "POST", body: { fileId }, signal, retries: 0 })
  } catch (error) {
    if (error instanceof DesignError) error.payload = { ...(error.payload ?? {}), orphanFileId: fileId }
    throw error
  }
  const finalId = confirmed?.fileId ?? fileId
  return { fileId: finalId, url: confirmed?.url ?? null, name }
}

/** 批量上传，保序；任何一张失败整体失败（生成请求不能缺图）。支持 URL/字符串与 {bytes,name} 两种来源。 */
/** 批量上传前的总量估算（只估 data URL 与二进制；URL 素材不计入，单文件上限仍由 uploadAsset 按真实字节拦）。 */
function approxBytesOf(item) {
  if (!item) return 0
  if (typeof item === "string") {
    const match = /^data:[^,]*;base64,(.*)$/s.exec(item)
    return match ? Math.floor((match[1].length * 3) / 4) : 0
  }
  const bytes = item?.bytes ?? item
  return Number(bytes?.length) || 0
}

export async function uploadAssets(credential, sources, { prefix = "reference", signal, fetcher, accept = "any", limits = null, concurrency = 3 } = {}) {
  const list = (Array.isArray(sources) ? sources : [sources]).filter((item) => item != null && item !== "")
  // D11：站点规则的跨素材总量闸（maxTotalCount / maxTotalMb）同样在 assetCreate 之前拦。
  if (limits) {
    const maxTotalCount = Number(limits.total?.maxCount)
    if (Number.isFinite(maxTotalCount) && list.length > maxTotalCount) {
      throw new DesignError(`本次最多上传 ${maxTotalCount} 个参考素材，收到 ${list.length} 个`, { code: "TOO_MANY_REFERENCES", status: 400 })
    }
    const maxTotalMb = Number(limits.total?.maxMb)
    if (Number.isFinite(maxTotalMb) && maxTotalMb > 0) {
      const total = list.reduce((sum, item) => sum + approxBytesOf(item), 0)
      if (total > maxTotalMb * 1024 * 1024) {
        throw new DesignError(`参考素材总大小超过站点上限 ${maxTotalMb}MB`, { code: "UNSUPPORTED_MEDIA", status: 400 })
      }
    }
  }
  const out = new Array(list.length)
  let cursor = 0
  let failure = null
  const worker = async () => {
    while (!failure) {
      const index = cursor
      cursor += 1
      if (index >= list.length) return
      const item = list[index]
      const isBlobSource = item && typeof item === "object" && !(item instanceof Uint8Array) && !Buffer.isBuffer(item) && item.bytes
      const source = isBlobSource ? item.bytes : item
      const fileName = isBlobSource && item.name ? item.name : `${prefix}-${index + 1}`
      try {
        out[index] = await uploadAsset(credential, source, { fileName, signal, fetcher, accept, limits })
      } catch (error) {
        if (!failure) failure = error
        return
      }
    }
  }
  try {
    // Bounded concurrency (default 3): 30 refs no longer wait 30 serial create/PUT/confirm rounds; order preserved.
    await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, list.length)) }, () => worker()))
    if (failure) throw failure
  } catch (error) {
    // 批量上传后续失败时，前面已 confirm 的素材也是孤儿（站点无删除端点）：把已成功清单
    // 连同本次失败的 orphanFileId 一并挂进 payload，供 errorResponse 暴露给宿主排查/手工清理（audit-147 P3-1）。
    if (error instanceof DesignError) {
      const confirmed = out.filter(Boolean).map((item) => item.fileId).filter(Boolean)
      const own = error.payload?.orphanFileId ? [error.payload.orphanFileId] : []
      const orphans = [...confirmed, ...own]
      if (orphans.length) error.payload = { ...(error.payload ?? {}), orphanFileIds: orphans }
    }
    throw error
  }
  return out
}
