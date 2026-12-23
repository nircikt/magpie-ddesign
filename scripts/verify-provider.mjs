#!/usr/bin/env node
// verify-provider.mjs — 装机后用显式文本模型验证 ddesign，而不是裸跑 provider test。
//
// 裸 `magpie provider test ddesign` 可能选到免费视频模型（如 HappyWan Prime V2V），
// 得到 500 “模型未在当前模型目录中发布”，看起来像插件坏了；本脚本固定 qwen4-max。
// 上游场景额度耗尽时返回 429，仍算“provider 可达”，因为这是上游限制，不是模型选择错误。
//
//   node scripts/verify-provider.mjs [--model qwen4-max] [--wait 20]

import { spawnSync } from "node:child_process"

const args = process.argv.slice(2)
const valueOf = (name, fallback) => {
  const i = args.indexOf(name)
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback
}
const model = valueOf("--model", "qwen4-max")
const waitSeconds = Math.max(0, Number(valueOf("--wait", "20")) || 0)
const command = process.platform === "win32" ? "magpie.com" : "magpie"
const run = (list) => spawnSync(command, list, {
  encoding: "utf8",
  timeout: 90_000,
  windowsHide: true,
  env: { ...process.env, NO_COLOR: "1" },
})

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
let listed = false
for (let i = 0; i <= waitSeconds; i += 1) {
  const result = run(["providers"])
  const text = `${result.stdout ?? ""}\n${result.stderr ?? ""}`
  if (/\bddesign\b/.test(text) && !/no provider/i.test(text)) {
    listed = true
    break
  }
  if (i < waitSeconds) await sleep(1000)
}
if (!listed) {
  console.error("FAIL ddesign provider 未出现在 magpie providers 中（等待目录刷新超时）")
  process.exit(2)
}

const result = run(["provider", "test", "ddesign", model])
const text = `${result.stdout ?? ""}\n${result.stderr ?? ""}`
const relevant = text.split(/\r?\n/).filter((line) => /ddesign|chat|429|500|502|no provider|场景通道|rate.?limit/i.test(line))
console.log(relevant.join("\n") || text.slice(-2000))
if (/\b200\b|✓ chat|场景通道资源耗尽|场景额度耗尽|\b429\b/i.test(text)) {
  console.log(`OK ddesign/${model} provider 可达（429 表示上游通道限制，不是插件模型选择错误）`)
  process.exit(0)
}
console.error(`FAIL ddesign/${model} 没有返回可识别的结果（exit ${result.status ?? "?"}）`)
process.exit(2)
