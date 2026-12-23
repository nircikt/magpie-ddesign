// magpie-ddesign —— 把堆友 D.DESIGN 接进 magpie。
//
// 这个文件只做装配：
//   ① config          provider + 模型表（可用文本 12 个、图片 7 个、视频 34 个：V2V 15 + I2V 19）
//   ② auth.methods    浏览器登录 / 粘贴 Cookie 两条登录路
//   ③ auth.loader     对话转发、图片与视频生成
//   ④ auth.usage      堆豆、今日到期、任务进度、卡片按钮
//   ⑤ auth.checkin    每日签到 + 领取任务奖励
//   ⑥ auth.action     卡片上的「领取任务与签到奖励」「打开活动页」「刷新堆豆」
//
// 本插件只做供应商反代，不注册任何 MCP 工具（无 tool 出口）：
// 工具定义会随每一次请求进 tools 数组、占上行字节，而查余额/任务这类账号自检
// 已由用量卡片与签到按钮覆盖，不需要再让 agent 背一份 schema。
// 需要账号查询工具的，用独立的工具插件，与本反代互不牵连。
//
// ⚠ 入口只导出 DDesignPlugin 与 _internal：多导出一个函数，magpie 会当成第二个插件。

import { readFileSync } from "node:fs"
import { PROVIDER } from "./src/context.mjs"
import { configHook, modelsHook } from "./src/hooks.mjs"
import { actionHook, checkinHook, loaderHook, methodsHook, usageHook } from "./src/auth.mjs"
import { providerManifest } from "./src/manifest.mjs"

const manifest = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"))
const provider = providerManifest(PROVIDER)

/** 默认 1（站点对并发敏感）；需要文本/媒体并行时显式设置，别静默放大。 */
function maxConcurrencyOf() {
  const configured = Number(process.env.DDESIGN_MAX_CONCURRENCY)
  if (Number.isFinite(configured) && configured >= 1) return Math.floor(configured)
  return provider.maxConcurrency || 1
}

// 契约铁律：fetch 优先用宿主注入的 options.fetch（代理/CA/隔离与宿主一致），没注入就回退 globalThis.fetch。
// 注入是实例级的：fetcher 随工厂闭包进各钩子、挂到 credential 上，同进程多实例互不覆盖。
export const DDesignPlugin = async (input, options) => {
  const fetcher = typeof options?.fetch === "function" ? options.fetch : null
  const maxConcurrency = maxConcurrencyOf()
  return {
    config: configHook(),
    auth: {
      provider: PROVIDER,
      icon: manifest.magpie.icon,
      ...(maxConcurrency ? { maxConcurrency } : {}),
      methods: methodsHook(fetcher),
      loader: loaderHook(fetcher),
      usage: usageHook(fetcher),
      checkin: checkinHook(fetcher),
      action: actionHook(fetcher),
    },
    provider: { id: PROVIDER, models: modelsHook(fetcher) },
  }
}

export const _internal = { manifest, provider }
