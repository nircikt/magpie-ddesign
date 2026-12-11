#!/usr/bin/env node
// magpie-ddesign 发布前自检 —— 对应 dsh-plugin-dev §8.B.2
//
//   node scripts/check.mjs      退出码 0 = 全过；1 = 有 FAIL
//
// 铁律：
//   · 不联网：只 import 源码、只调纯装配钩子，不碰 fetch / 网络 / magpie 进程。
//   · 不改文件：只 readFileSync，不写任何东西。
//   · 动态 import 真实源码断言（不是重抄表达式）；每节独立 catch —— 单条断言抛异常记 FAIL，
//     已收集的结果照样打印，脚本不崩。
//
// 覆盖 9 组断言：
//   1 manifest / 2 入口导出 / 3 工厂形状 / 4 config 静态模型 / 5 provider.models 动态目录
//   6 源码卫生（无本机路径 / 无真凭据 / 无 {{SECRET_}} 残留）/ 7 图标一致性 / 8 无裸包名依赖
//   9 行为层：真实跑 tests/（打桩 fetch 跑 loader，形状对了但行为坏了也算失败）
//
// 注：脚本里本身就写着禁用词的正则，所以扫描范围只含 index.mjs 与 src/**/*.mjs，
//     不含 scripts/ 与 tests/（否则自匹配）。

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const here = dirname(fileURLToPath(import.meta.url))
const root = dirname(here)
const PROVIDER_ID = "ddesign"
const ALLOWED_MODALITIES = ["text", "image", "audio", "video", "pdf"]
const ALLOWED_EXPORTS = ["DDesignPlugin", "_internal"]

// ────────────────────────────── 结果收集与打印 ──────────────────────────────
const results = []
let currentGroup = "(启动)"

const out = (line = "") => process.stdout.write(`${line}\n`)
const show = (v) => {
  if (typeof v === "string") return v
  if (v === undefined) return "undefined"
  try {
    const s = JSON.stringify(v)
    return s === undefined ? String(v) : s
  } catch {
    return String(v)
  }
}
const clip = (v, n = 150) => {
  const s = show(v)
  return s.length > n ? `${s.slice(0, n)}…` : s
}
const summarize = (items, max = 8) =>
  items.length <= max ? items.join("、") : `${items.slice(0, max).join("、")} …等共 ${items.length} 项`
const why = (error) => String(error?.message ?? error).replace(/\s+/g, " ").slice(0, 300)

function group(title) {
  currentGroup = title
  out(`\n── ${title} ──────────────────────────────`)
}
function pass(label, note) {
  results.push({ ok: true, group: currentGroup, label })
  out(`PASS  ${label}${note ? `  [${clip(note)}]` : ""}`)
}
function fail(label, reason) {
  results.push({ ok: false, group: currentGroup, label, reason: String(reason ?? "未知") })
  out(`FAIL  ${label}`)
  out(`      原因：${String(reason ?? "未知")}`)
}
/** 记录一条断言：失败打印 failReason，通过可给 passNote。返回布尔。 */
function check(conditional, label, failReason, passNote) {
  if (conditional) {
    pass(label, passNote)
    return true
  }
  fail(label, failReason)
  return false
}
class StopSection extends Error {}
/** 前置断言：失败即终止本节（避免后面连环误报），剩余断言标记跳过。 */
function must(conditional, label, failReason, passNote) {
  if (!check(conditional, label, failReason, passNote)) throw new StopSection(label)
}
async function section(title, fn) {
  group(title)
  const before = results.length
  try {
    await fn()
  } catch (error) {
    if (error instanceof StopSection) out("      （前置断言失败，本节其余断言已跳过）")
    else fail(`${title} 执行异常`, `未预期异常：${why(error)}`)
  }
  if (results.length === before) fail(`${title} 未产生任何断言`, "本节没有执行任何 check()")
}

function listSources() {
  const files = []
  const pushFile = (p) => {
    if (existsSync(p) && statSync(p).isFile() && p.endsWith(".mjs")) files.push(p)
  }
  pushFile(join(root, "index.mjs"))
  const walk = (dir) => {
    if (!existsSync(dir)) return
    for (const name of readdirSync(dir)) {
      if (name === "node_modules" || name.startsWith(".")) continue
      const p = join(dir, name)
      let st
      try {
        st = statSync(p)
      } catch {
        continue // 其他 agent 正在改文件时可能瞬时消失
      }
      if (st.isDirectory()) walk(p)
      else if (name.endsWith(".mjs")) files.push(p)
    }
  }
  walk(join(root, "src"))
  return [...new Set(files)].sort()
}

const rel = (p) => relative(root, p).replace(/\\/g, "/")
const pkgPath = join(root, "package.json")

out("magpie-ddesign 自检（不联网 / 不改文件 / 动态 import 真实源码）")
out(`根目录：${root}`)
out(`Node  ：${process.version}`)

// ────────────────────────────── 1. manifest ──────────────────────────────
let pkg = null
await section("1/8 manifest（package.json）", () => {
  let raw = ""
  try {
    raw = readFileSync(pkgPath, "utf8")
  } catch (error) {
    must(false, "package.json 可解析", `读不到 package.json：${why(error)}`)
  }
  must(raw.trim().length > 0, "package.json 非空", "文件为空")
  try {
    pkg = JSON.parse(raw)
  } catch (error) {
    pkg = null
    must(false, "package.json 可解析", `JSON 语法错误：${why(error)}`)
  }
  pass("package.json 可解析", `${pkg.name ?? "?"}@${pkg.version ?? "?"}`)

  const magpie = pkg.magpie
  must(magpie && typeof magpie === "object", "存在 magpie 段", `实际 ${clip(magpie)}`)
  check(
    typeof magpie.name === "string" && magpie.name.trim() !== "",
    "magpie.name 非空（显示名）",
    `实际 ${show(magpie.name)}`,
    show(magpie.name),
  )

  const icon = magpie.icon
  must(typeof icon === "string" && icon.length > 0, "magpie.icon 存在", `实际类型 ${typeof icon}`)
  check(icon.startsWith("data:image/"), "magpie.icon 以 data:image/ 开头", `实际前缀 ${clip(icon, 40)}`)
  const iconMatch = /^data:image\/([A-Za-z0-9.+-]+);base64,([\s\S]+)$/.exec(icon)
  must(iconMatch, "magpie.icon 是 base64 data URL", `前缀 ${clip(icon, 60)}`)
  const b64 = iconMatch[2].replace(/\s+/g, "")
  must(
    /^[A-Za-z0-9+/]+={0,2}$/.test(b64) && b64.length % 4 === 0,
    "magpie.icon 的 base64 字符合法",
    `长度 ${b64.length}（须为 4 的倍数、无非法字符）`,
  )
  const bytes = Buffer.from(b64, "base64")
  check(bytes.length > 500, "magpie.icon 能 base64 解码且 > 500 字节", `${bytes.length} 字节，太短`, `${bytes.length} 字节 · ${iconMatch[1]}`)

  const providers = magpie.providers
  must(providers && typeof providers === "object", "magpie.providers 存在", `实际 ${show(typeof providers)}`)
  const prov = providers[PROVIDER_ID]
  must(prov && typeof prov === "object", `magpie.providers.${PROVIDER_ID} 存在`, `实际键：${Object.keys(providers).join("、")}`)
  check(prov.id === PROVIDER_ID, `magpie.providers.${PROVIDER_ID}.id === "${PROVIDER_ID}"`, `实际 ${show(prov.id)}`, show(prov.id))
  check(
    typeof prov.name === "string" && prov.name.trim() !== "",
    `magpie.providers.${PROVIDER_ID}.name 非空`,
    `实际 ${show(prov.name)}`,
    show(prov.name),
  )
  check(
    typeof prov.website === "string" && prov.website.startsWith("https://"),
    `magpie.providers.${PROVIDER_ID}.website 以 https:// 开头`,
    `实际 ${show(prov.website)}`,
    show(prov.website),
  )

  const entryOf = (v) => (typeof v === "string" ? v : v && typeof v === "object" ? v["."] : null)
  const mainEntry = entryOf(pkg.main)
  const exportsEntry = entryOf(pkg.exports)
  check(mainEntry === "./index.mjs", 'main 指向 "./index.mjs"', `实际 ${show(pkg.main)}`, show(pkg.main))
  check(exportsEntry === "./index.mjs", 'exports 指向 "./index.mjs"', `实际 ${show(pkg.exports)}`, show(pkg.exports))
  const realEntry = join(root, mainEntry ?? "index.mjs")
  check(existsSync(realEntry), "入口文件在磁盘上存在", rel(realEntry), rel(realEntry))
  check(pkg.type === "module", 'type === "module"', `实际 ${show(pkg.type)}`, show(pkg.type))
})

// ────────────────────────────── 2. 入口导出 ──────────────────────────────
let mod = null
await section("2/8 入口导出（只能有一个插件工厂）", async () => {
  const entryPath = join(root, "index.mjs")
  must(existsSync(entryPath), "index.mjs 存在", rel(entryPath))
  try {
    mod = await import(pathToFileURL(entryPath).href)
  } catch (error) {
    must(false, "index.mjs 可动态 import", why(error))
  }
  pass("index.mjs 可动态 import")

  const keys = Object.keys(mod).sort()
  const extra = keys.filter((k) => !ALLOWED_EXPORTS.includes(k))
  const missing = ALLOWED_EXPORTS.filter((k) => !keys.includes(k))
  check(
    extra.length === 0,
    "入口只导出 DDesignPlugin 与 _internal",
    `多出：${extra.join("、")}（多导出函数 = 被当第二个插件，致命）`,
    keys.join("、"),
  )
  check(missing.length === 0, "入口包含 DDesignPlugin 与 _internal", `缺少：${missing.join("、")}`, keys.join("、"))
  check(typeof mod.DDesignPlugin === "function", "DDesignPlugin 是 function", `实际 ${typeof mod.DDesignPlugin}`)
  check(typeof mod._internal === "object" && mod._internal !== null, "_internal 是对象", `实际 ${typeof mod._internal}`)
})

// ────────────────────────────── 3. 工厂形状 ──────────────────────────────
let hooks = null
await section("3/8 工厂形状（config / auth / provider）", async () => {
  must(typeof mod?.DDesignPlugin === "function", "DDesignPlugin 可调用", "入口没有导出 DDesignPlugin")
  try {
    hooks = await mod.DDesignPlugin()
  } catch (error) {
    must(false, "await DDesignPlugin() 返回对象", why(error))
  }
  must(hooks && typeof hooks === "object", "await DDesignPlugin() 返回对象", `实际 ${clip(hooks)}`, `键：${Object.keys(hooks ?? {}).join("、")}`)

  check(typeof hooks.config === "function", "hooks.config 是 function", `实际 ${typeof hooks.config}`)

  const auth = hooks.auth
  must(auth && typeof auth === "object", "hooks.auth 存在", `实际 ${show(typeof auth)}`)
  check(auth.provider === PROVIDER_ID, `hooks.auth.provider === "${PROVIDER_ID}"`, `实际 ${show(auth.provider)}`, show(auth.provider))

  const methods = auth.methods
  must(Array.isArray(methods), "hooks.auth.methods 是数组", `实际 ${typeof methods}`)
  check(methods.length > 0, "hooks.auth.methods 非空", "登录方式为空", `${methods.length} 种登录方式`)
  const badMethods = methods
    .map((m, i) => {
      const miss = []
      if (typeof m?.type !== "string" || m.type === "") miss.push("type")
      if (typeof m?.label !== "string" || m.label === "") miss.push("label")
      return miss.length ? `methods[${i}] 缺 ${miss.join("/")}` : null
    })
    .filter(Boolean)
  check(
    badMethods.length === 0,
    "methods 每项都有 type 与 label",
    summarize(badMethods),
    methods.map((m) => `${m?.type}:${m?.label}`).join("、"),
  )

  for (const name of ["loader", "usage", "checkin", "action"]) {
    check(typeof auth[name] === "function", `hooks.auth.${name} 是 function`, `实际 ${typeof auth[name]}`)
  }

  const provider = hooks.provider
  must(provider && typeof provider === "object", "hooks.provider 存在", `实际 ${show(typeof provider)}`)
  check(provider.id === PROVIDER_ID, `hooks.provider.id === "${PROVIDER_ID}"`, `实际 ${show(provider.id)}`, show(provider.id))
  check(typeof provider.models === "function", "hooks.provider.models 是 function", `实际 ${typeof provider.models}`)

  const tool = hooks.tool
  must(tool && typeof tool === "object", "hooks.tool 存在（只读工具集）", `实际 ${show(typeof tool)}`)
  const badTools = []
  for (const [name, t] of Object.entries(tool)) {
    if (!/^[A-Za-z0-9_-]{1,48}$/.test(name)) badTools.push(`${name}(名字非法)`)
    if (typeof t?.description !== "string" || !t.description.trim()) badTools.push(`${name}(缺 description)`)
    if (t?.args?.type !== "object" || typeof t?.args?.properties !== "object") badTools.push(`${name}(args 不是 JSON Schema 对象)`)
    if (t?.args?.additionalProperties !== false) badTools.push(`${name}(args 未关 additionalProperties)`)
    if (typeof t?.execute !== "function") badTools.push(`${name}(缺 execute)`)
  }
  check(badTools.length === 0, "每个 tool 短名/description/args schema/execute 齐全", summarize(badTools), Object.keys(tool).join("、"))
  const wantTools = ["balance", "tasks", "records", "generating"]
  const missTools = wantTools.filter((name) => !tool[name])
  check(missTools.length === 0, "四个只读工具齐全（balance/tasks/records/generating）", `缺 ${missTools.join("、")}`, wantTools.join("、"))
})

// ────────────────────────────── 4. config 静态模型 ──────────────────────────────
let cfg = null
await section("4/8 config 静态模型（未登录也必须给模型）", async () => {
  must(typeof hooks?.config === "function", "hooks.config 可调用", "工厂未返回 config")
  cfg = {}
  try {
    await hooks.config(cfg)
  } catch (error) {
    must(false, "await hooks.config({}) 不抛异常", why(error))
  }
  pass("await hooks.config({}) 不抛异常")

  const models = cfg?.provider?.[PROVIDER_ID]?.models
  must(
    models && typeof models === "object",
    `cfg.provider.${PROVIDER_ID}.models 存在`,
    `实际 ${models === undefined ? "undefined" : typeof models}`,
  )
  const ids = Object.keys(models)
  must(ids.length > 0, "config 未登录也有静态模型（否则卡片 0 models）", "模型表为空", `${ids.length} 个`)

  const badName = []
  const badCtx = []
  const badIn = []
  const badOut = []
  const validModalities = (v) => Array.isArray(v) && v.length > 0 && v.every((x) => ALLOWED_MODALITIES.includes(x))
  for (const [id, m] of Object.entries(models)) {
    if (typeof m?.name !== "string" || m.name.trim() === "") badName.push(id)
    if (!(typeof m?.limit?.context === "number" && m.limit.context > 1)) badCtx.push(`${id}(limit.context=${show(m?.limit?.context)})`)
    if (!validModalities(m?.modalities?.input)) badIn.push(`${id}(${show(m?.modalities?.input)})`)
    if (!validModalities(m?.modalities?.output)) badOut.push(`${id}(${show(m?.modalities?.output)})`)
  }
  const allowedText = ALLOWED_MODALITIES.join("/")
  check(badName.length === 0, "每个静态模型都有 name", summarize(badName), `${ids.length} 个模型`)
  check(
    badCtx.length === 0,
    "每个静态模型 limit.context > 1",
    summarize(badCtx),
    `最小 limit.context = ${Math.min(...ids.map((id) => Number(models[id]?.limit?.context) || 0))}`,
  )
  check(badOut.length === 0, `每个静态模型 modalities.output 是数组且元素只在 [${allowedText}] 内`, summarize(badOut), "全部合法")
  check(badIn.length === 0, `每个静态模型 modalities.input 是数组且元素只在 [${allowedText}] 内`, summarize(badIn), "全部合法")
})

// ────────────────────────────── 5. provider.models 动态目录 ──────────────────────────────
await section("5/8 provider.models 动态目录", async () => {
  must(typeof hooks?.provider?.models === "function", "hooks.provider.models 可调用", "工厂未返回 provider.models")
  const firstCall = "hooks.provider.models({}, {})"
  const secondCall = `hooks.provider.models(cfg.provider.${PROVIDER_ID}, { auth })`
  let entries = null
  let usedCall = firstCall
  try {
    entries = await hooks.provider.models({}, {})
  } catch (error) {
    usedCall = secondCall
    try {
      entries = await hooks.provider.models(cfg?.provider?.[PROVIDER_ID] ?? {}, { auth: { type: "api", key: "" } })
    } catch (error2) {
      must(false, `await ${firstCall} 不抛异常`, `${why(error)}；按源码签名 ${secondCall} 也抛：${why(error2)}`)
    }
  }
  must(entries && typeof entries === "object", `await ${usedCall} 返回对象`, `实际 ${clip(entries)}`)
  const ids = Object.keys(entries)
  must(ids.length > 0, "动态目录非空", "返回了空对象", `${ids.length} 个条目 · 调用 ${usedCall}`)

  // 模型表里的合法上游 id：api.id 允许等于自身 id，或映射到表内 apiId
  const knownApiIds = new Set()
  let tableNote = ""
  try {
    const table = await import(pathToFileURL(join(root, "src", "models.mjs")).href)
    for (const m of table.TEXT_MODELS ?? []) if (m?.apiId) knownApiIds.add(m.apiId)
    for (const m of table.MEDIA_MODELS ?? []) {
      if (m?.apiId) knownApiIds.add(m.apiId)
      if (m?.id) knownApiIds.add(m.id)
    }
    tableNote = `模型表 ${knownApiIds.size} 个 id`
  } catch (error) {
    tableNote = `模型表读不到（${why(error)}），映射分支降级为「api.id 必须等于自身 id」`
  }

  const FIVE = ALLOWED_MODALITIES
  const badApi = []
  const badIn = []
  const badOut = []
  const badToolcall = []
  const badCtx = []
  const badStatus = []
  for (const [id, e] of Object.entries(entries)) {
    const apiId = e?.api?.id
    if (typeof apiId !== "string" || apiId === "") badApi.push(`${id}(缺 api.id)`)
    else if (apiId !== id && knownApiIds.size > 0 && !knownApiIds.has(apiId)) badApi.push(`${id}(api.id=${apiId} 不在模型表)`)

    const missIn = FIVE.filter((k) => typeof e?.capabilities?.input?.[k] !== "boolean")
    if (missIn.length) badIn.push(`${id}(缺 ${missIn.join("/")})`)
    const missOut = FIVE.filter((k) => typeof e?.capabilities?.output?.[k] !== "boolean")
    if (missOut.length) badOut.push(`${id}(缺 ${missOut.join("/")})`)

    if (typeof e?.capabilities?.toolcall !== "boolean") badToolcall.push(`${id}(${show(e?.capabilities?.toolcall)})`)
    if (typeof e?.toolcall !== "boolean") badToolcall.push(`${id}(顶层 toolcall=${show(e?.toolcall)})`)
    if (!(typeof e?.limit?.context === "number" && e.limit.context >= 1)) badCtx.push(`${id}(limit.context=${show(e?.limit?.context)})`)
    if (e?.status !== "active") badStatus.push(`${id}(status=${show(e?.status)})`)
  }

  check(
    badApi.length === 0,
    "每条目 api.id 存在，且等于自身 id 或映射到表内 apiId",
    `${summarize(badApi)}${tableNote ? ` · ${tableNote}` : ""}`,
    tableNote,
  )
  check(badIn.length === 0, "capabilities.input 五类布尔齐全（text/image/audio/video/pdf）", summarize(badIn), "全部齐全")
  check(badOut.length === 0, "capabilities.output 五类布尔齐全（text/image/audio/video/pdf）", summarize(badOut), "全部齐全")
  check(badToolcall.length === 0, "capabilities.toolcall 与顶层 toolcall 都是 boolean", summarize(badToolcall), "全部合法")
  check(badCtx.length === 0, "每条目 limit.context >= 1", summarize(badCtx), "全部合法")
  check(badStatus.length === 0, '每条目 status === "active"', summarize(badStatus), "全部 active")
})

// ────────────────────────────── 6. 源码卫生 ──────────────────────────────
await section("6/8 源码卫生（无本机路径 / 无真凭据 / 无占位符残留）", () => {
  const files = listSources()
  must(files.length > 0, "找到待扫描源码（index.mjs + src/**/*.mjs）", "一个文件都没有", `${files.length} 个文件`)
  const sources = files.map((f) => ({ file: rel(f), text: readFileSync(f, "utf8") }))

  const RULES = [
    {
      // 盘符必须前面是字符串/空白/括号边界，避免把 "https://" 里的 "s:/" 当盘符
      label: "无本机绝对路径（盘符、home 目录、Users 目录）",
      re: /(?:^|[\s"'`(=,:[])[A-Za-z]:[\\/]|\/home\/|\/Users\//g,
    },
    {
      // 占位写法 `JSESSIONID=...`（值是省略号/尖括号/{{…}}）不算；只要 6 位以上实值
      label: "无疑似真实 Cookie（JSESSIONID / tfstk / cna / XSRF-TOKEN 带实值）",
      re: /(?:JSESSIONID|tfstk|cna|XSRF-TOKEN)=(?!\.{2,}|<|\{|xxx)[A-Za-z0-9%_.~+-]{6,}/g,
    },
    { label: "无疑似真实 API key（sk-…）", re: /\bsk-[A-Za-z0-9]{20,}\b/g },
    { label: "无云厂商 AK/SK（AKID… / stsToken=长串）", re: /\bAKID[A-Za-z0-9]{4,}|stsToken=["']?[A-Za-z0-9%+/=_-]{20,}/g },
    { label: "无 {{SECRET_ 占位符字面量残留", re: /\{\{SECRET_/g },
  ]

  for (const rule of RULES) {
    const hits = []
    for (const { file, text } of sources) {
      const lines = text.split("\n")
      rule.re.lastIndex = 0
      let m
      while ((m = rule.re.exec(text)) !== null) {
        if (m[0] === "") {
          rule.re.lastIndex++
          continue
        }
        const line = text.slice(0, m.index).split("\n").length
        const lineText = (lines[line - 1] ?? "").split(m[0]).join("«已隐去»").trim().slice(0, 110)
        hits.push(`${file}:${line}「${lineText}」`)
      }
    }
    check(hits.length === 0, rule.label, summarize(hits), `${sources.length} 个文件干净`)
  }
})

// ────────────────────────────── 7. 图标一致性 ──────────────────────────────
await section("7/8 图标一致性", () => {
  must(pkg?.magpie, "package.json 有 magpie 段", "无 magpie 段，无法比对图标")
  const top = pkg.magpie.icon
  const provIcon = pkg.magpie.providers?.[PROVIDER_ID]?.icon
  if (provIcon === undefined) {
    pass(`providers.${PROVIDER_ID}.icon 未声明，跳过一致性比对`, `magpie.icon ${String(top ?? "").length} 字符`)
    return
  }
  check(
    top === provIcon,
    "magpie.icon 与 providers.ddesign.icon 完全相同",
    `magpie.icon ${String(top ?? "").length} 字符 ≠ providers 的 ${String(provIcon).length} 字符`,
    `${String(top).length} 字符一致`,
  )
})

// ────────────────────────────── 8. 无裸包名依赖 ──────────────────────────────
await section("8/8 无 node_modules 依赖（导入只能是 node: 或相对路径）", () => {
  const files = listSources()
  must(files.length > 0, "找到待扫描源码", "一个文件都没有")
  const SPEC_RE = /(?:\bfrom\s*|(?:^|[^.\w])import\s*\(\s*|(?:^|\n)\s*import\s*)["']([^"'\n]+)["']/g
  const all = []
  const offenders = []
  for (const f of files) {
    const text = readFileSync(f, "utf8")
    SPEC_RE.lastIndex = 0
    let m
    while ((m = SPEC_RE.exec(text)) !== null) {
      const spec = m[1]
      const line = text.slice(0, m.index).split("\n").length
      all.push(spec)
      const ok = spec.startsWith("node:") || spec.startsWith("./") || spec.startsWith("../")
      if (!ok) offenders.push(`${rel(f)}:${line} -> ${spec}`)
    }
  }
  const unique = [...new Set(all)]
  must(
    unique.length > 0,
    "扫描到 import 说明符",
    "一个 import 都没扫到（正则或源码结构变了）",
    `${all.length} 处 / ${unique.length} 个不同模块`,
  )
  const nodeBuiltins = unique.filter((s) => s.startsWith("node:"))
  const relativeOnes = unique.filter((s) => s.startsWith("./") || s.startsWith("../"))
  check(
    offenders.length === 0,
    "全部 import 都是 node: 前缀或相对路径（无裸包名 / 绝对路径 / URL）",
    summarize(offenders),
    `${nodeBuiltins.length} 个 node: 内置 + ${relativeOnes.length} 个相对模块`,
  )
})

// ────────────────────────────── 9 行为层：真的把测试跑一遍 ──────────────────────────────
// 前面 8 组都只验形状。上游 5xx 被吞成 200 空回复那种 bug 形状是全对的，
// 所以这里必须真跑 tests/：hook 打桩、fetch 打桩，跑不过就不许发版。
group("9 行为层：node --test")
{
  const { spawnSync } = await import("node:child_process")
  const testDir = join(root, "tests")
  const files = existsSync(testDir) ? readdirSync(testDir).filter((name) => name.endsWith(".test.mjs")).sort() : []
  check(files.length >= 8, "tests/ 至少 8 个测试文件", `实得 ${files.length} 个：${files.join(", ") || "(空)"}`)
  const behavior = files.find((name) => name.includes("behavior"))
  check(Boolean(behavior), "存在行为层测试（打桩 fetch 跑 loader）", `实得 ${behavior ?? "缺"}`)
  // Windows 上 `--test tests/` 会把目录当成一个文件去 import 然后失败，所以自己列出文件传进去
  const run = spawnSync(process.execPath, ["--test", ...files.map((name) => join("tests", name))], { cwd: root, encoding: "utf8", timeout: 300_000 })
  const text = `${run.stdout ?? ""}\n${run.stderr ?? ""}`
  const pick = (label) => {
    const match = new RegExp(`[#ℹ] ${label} (\\d+)`).exec(text)
    return match ? Number(match[1]) : null
  }
  const total = pick("tests")
  const failCount = pick("fail")
  check(
    run.status === 0 && failCount === 0,
    "node --test 全部通过（形状对了但行为坏了也算失败）",
    `exit=${run.status} fail=${failCount} :: ${text.split(/\r?\n/).filter((line) => /not ok|✖/.test(line)).slice(0, 6).join(" | ")}`,
    `共 ${total ?? "?"} 条`,
  )
}

// ────────────────────────────── 汇总 ──────────────────────────────
const failed = results.filter((r) => !r.ok)
const passedCount = results.length - failed.length
out("\n═════════════════════════════════════════════")
if (failed.length) {
  out("FAIL 清单：")
  for (const [i, r] of failed.entries()) {
    out(`  ${i + 1}. [${r.group}] ${r.label}`)
    out(`     ${String(r.reason).slice(0, 500)}`)
  }
  out("")
}
out(`通过 ${passedCount} / 失败 ${failed.length}`)

if (failed.length) process.exitCode = 1
