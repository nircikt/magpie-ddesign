// 只读工具 —— 让任何 agent 在对话里查堆友账号：堆豆余额、任务、堆豆流水、在途生成任务。
//
// 凭据来源：magpie 的 plugin-auth.json（与插件自己请求用同一份记录），只读不写；
// 写凭据永远由登录/续期负责。返回值绝不含 cookie/csrf 明文。
// 解析序：ctx.directory 下有 plugin-auth.json 才直接用（测试注入/显式覆盖），
// 否则回退 magpie 配置目录（MAGPIE_CONFIG > XDG_CONFIG_HOME > ~/.config/magpie）。
// 契约（dsh-plugin-dev §6）：execute 返回可 JSON 序列化的普通对象，不是 Response/字符串；
// ctx.abort（宿主 55s AbortSignal）必须透传到每一个网络调用。
import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

import { PROVIDER, API, LOGIN_URL } from "./context.mjs"
import { readCredential } from "./credential.mjs"
import { withFetcher } from "./fetch-impl.mjs"
import { isSignInError, request } from "./http.mjs"
import { findDailyTask, readBalance, readExpiring, readRecords, readTasks } from "./points.mjs"

export function magpieConfigDir() {
  return process.env.MAGPIE_CONFIG || join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "magpie")
}

/** ctx.directory 是会话工作目录（宿主实证），不是 magpie 配置目录；其下有 plugin-auth.json 才优先用。 */
export function storeDirOf(directory) {
  const dir = String(directory ?? "")
  if (dir && existsSync(join(dir, "plugin-auth.json"))) return dir
  return magpieConfigDir()
}

export function readStore(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")) ?? {}
  } catch {
    return {}
  }
}

export function recordsOf(store) {
  return Object.keys(store)
    .filter((key) => key === PROVIDER || key.startsWith(`${PROVIDER}#`))
    .map((key) => ({ key, auth: store[key] }))
    .filter((record) => record.auth && typeof record.auth === "object")
}

/** 多账号：want 为空取存储序第一条（ddesign 记录没有 savedAt，不编造时间排序）；
 *  否则按账号名（ddesign# 后段）/完整存储键/昵称/accountId 精确匹配。
 *  匹配不到时把可用账号列出来，绝不静默落到别的账号上。 */
export function pickAccount(store, want = "") {
  const all = recordsOf(store)
  const accounts = all.map((record) => record.key)
  const w = String(want ?? "").trim()
  if (!w) return { rec: all[0] ?? null, accounts }
  const rec = all.find((record) =>
    record.key === w ||
    record.key === `${PROVIDER}#${w}` ||
    String(record.auth?.metadata?.username ?? "") === w ||
    String(record.auth?.accountId ?? "") === w
  ) ?? null
  return { rec, accounts }
}

const ACCOUNT_ARG = {
  type: "string",
  description: "多账号时选哪个（账号名，即 ddesign# 后面那段；缺省用第一个账号）",
}

export function createTools({ fetcher = null, storeDir } = {}) {
  function clientOf(args, ctx) {
    const dir = storeDir ?? storeDirOf(ctx?.directory)
    const store = readStore(join(dir, "plugin-auth.json"))
    const { rec, accounts } = pickAccount(store, args?.account)
    if (!rec) return { client: null, accounts }
    const credential = withFetcher(readCredential(rec.auth), fetcher)
    if (!credential.cookie) return { client: null, accounts }
    return {
      client: credential,
      accountKey: rec.key,
      who: String(rec.auth?.metadata?.username ?? rec.auth?.accountId ?? ""),
      accounts,
    }
  }
  const noAccount = (want, accounts) => ({
    signedIn: false,
    error: want
      ? `没有叫 "${want}" 的堆友账号（可用：${accounts.join(", ") || "无"}）`
      : "堆友未登录",
    hint: `在 magpie 里登录堆友（浏览器登录或粘贴 Cookie）：${LOGIN_URL}`,
    accounts,
  })
  // 错误统一形状：登录失效如实报 signedIn:false；其余带 code/status 供 agent 判断，不吞成 ok:true。
  const failure = (error) => isSignInError(error)
    ? { signedIn: false, ok: false, error: "堆友登录已失效，请在 magpie 里重新登录", code: String(error?.code ?? "") }
    : { signedIn: true, ok: false, error: String(error?.message ?? error), code: String(error?.code ?? ""), status: error?.status ?? 0 }

  return {
    balance: {
      description: "查堆友 D.DESIGN 的堆豆余额与今日到期数量。只读。amount 为 null 表示站点未返回余额（按未知处理，不是 0）。",
      args: { type: "object", properties: { account: ACCOUNT_ARG }, additionalProperties: false },
      async execute(args, ctx = {}) {
        const { client, accountKey, who, accounts } = clientOf(args, ctx)
        if (!client) return noAccount(args?.account, accounts)
        try {
          const [balance, expiring] = await Promise.all([
            readBalance(client, { signal: ctx.abort }),
            readExpiring(client, { signal: ctx.abort }).catch(() => null),
          ])
          const out = { signedIn: true, ok: true, account: accountKey, who, amount: balance.amount }
          if (balance.amount == null) out.note = "站点未返回余额，按未知处理（不是 0）"
          if (expiring?.pointCount != null) out.expiringToday = expiring.pointCount
          return out
        } catch (error) {
          return failure(error)
        }
      },
    },

    tasks: {
      description: "查堆友的任务列表（含每日签到）：名称、奖励堆豆、是否已完成。只读不领取；领取用 magpie 额度卡片的签到按钮。",
      args: { type: "object", properties: { account: ACCOUNT_ARG }, additionalProperties: false },
      async execute(args, ctx = {}) {
        const { client, accountKey, who, accounts } = clientOf(args, ctx)
        if (!client) return noAccount(args?.account, accounts)
        try {
          const tasks = await readTasks(client, { signal: ctx.abort })
          const daily = findDailyTask(tasks)
          return {
            signedIn: true,
            ok: true,
            account: accountKey,
            who,
            dailyCheckin: daily ? { finished: daily.finished, reward: daily.reward } : null,
            pending: tasks.filter((task) => !task.finished && task.taskType !== "EVERYDAY").length,
            tasks: tasks.map((task) => ({
              name: task.name,
              actionType: task.actionType,
              taskType: task.taskType,
              reward: task.reward,
              finished: task.finished,
              state: task.state,
            })),
          }
        } catch (error) {
          return failure(error)
        }
      },
    },

    records: {
      description: "查堆友堆豆流水（收入/支出明细，含到期日）。只读。建单超时后可用它核对堆豆是否已被扣。",
      args: {
        type: "object",
        properties: {
          pageNo: { type: "integer", description: "页码（从 1 起，默认 1）", minimum: 1 },
          pageSize: { type: "integer", description: "每页条数（1-50，默认 20）", minimum: 1, maximum: 50 },
          account: ACCOUNT_ARG,
        },
        additionalProperties: false,
      },
      async execute(args, ctx = {}) {
        const { client, accountKey, who, accounts } = clientOf(args, ctx)
        if (!client) return noAccount(args?.account, accounts)
        // 宿主预校验不是唯一防线：null/空串按缺省（Number(null)=0 会把缺省吞成 1），
        // NaN 才回落默认，小数 floor，范围钳住。
        const numOf = (v) => (v == null || v === "" ? NaN : Number(v))
        const page = numOf(args?.pageNo)
        const size = numOf(args?.pageSize)
        const pageNo = Math.max(1, Math.floor(Number.isFinite(page) ? page : 1))
        const pageSize = Math.min(50, Math.max(1, Math.floor(Number.isFinite(size) ? size : 20)))
        try {
          const records = await readRecords(client, { pageNo, pageSize, signal: ctx.abort })
          return { signedIn: true, ok: true, account: accountKey, who, pageNo, pageSize, records }
        } catch (error) {
          return failure(error)
        }
      },
    },

    generating: {
      description: "查堆友在途的生成任务（图片/视频，站点原始列表）。只读。建单超时后先查这里确认任务是否已提交，避免重复建单重复扣豆。",
      args: { type: "object", properties: { account: ACCOUNT_ARG }, additionalProperties: false },
      async execute(args, ctx = {}) {
        const { client, accountKey, who, accounts } = clientOf(args, ctx)
        if (!client) return noAccount(args?.account, accounts)
        try {
          // 站点该端点的返回形状未逐字段实证：原样透传 data，不编造归一结构（O4）。
          const data = await request(client, API.generating, { signal: ctx.abort })
          return { signedIn: true, ok: true, account: accountKey, who, generating: data ?? null }
        } catch (error) {
          return failure(error)
        }
      },
    },
  }
}