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
// ⚠ 入口只导出 DDesignPlugin 与 _internal：多导出一个函数，magpie 会当成第二个插件。

import { readFileSync } from "node:fs"
import { PROVIDER } from "./src/context.mjs"
import { configHook, modelsHook } from "./src/hooks.mjs"
import { actionHook, checkinHook, loaderHook, methodsHook, usageHook } from "./src/auth.mjs"
import { providerManifest } from "./src/manifest.mjs"

const manifest = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"))
const provider = providerManifest(PROVIDER)

export const DDesignPlugin = async () => ({
  config: configHook(),
  auth: {
    provider: PROVIDER,
    icon: manifest.magpie.icon,
    ...(provider.maxConcurrency ? { maxConcurrency: provider.maxConcurrency } : {}),
    methods: methodsHook(),
    loader: loaderHook(),
    usage: usageHook(),
    checkin: checkinHook(),
    action: actionHook(),
  },
  provider: { id: PROVIDER, models: modelsHook() },
})

export const _internal = { manifest, provider }
