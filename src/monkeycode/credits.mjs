// MonkeyCode 平台接口：网页会话换网关凭据、额度、订阅、签到（含 PoW 验证题）。
//
// 平台站（`platformBaseUrl`）只认**网页登录态 Cookie**（`monkeycode_ai_session`，
// HttpOnly，用户自己在浏览器里读不到），不认网关 API Key。所以：
// - 登录时用 Cookie 换一对 `oma_…` + `signing_secret`；
// - 额度 / 积分 / 签到只能带 Cookie 查。
// 没 Cookie 时推理照常，只是查不到额度、签不了到 —— 必须优雅降级。
//
// 全部接口都套 `{ code, data, message }` 信封：只有明确给了 `code` 且不为 0
// 才判业务失败（有的端点直接回裸对象）。

import { createHash } from "node:crypto"
import {
  cookieOf as cookieOfBase,
  describeFailure,
  isSessionPendingError,
  normalizeCookie as normalizeCookieBase,
  platformRequest,
  readNumber,
  unwrapEnvelope,
} from "../platform-http.mjs"

/** 签到验证题的求解次数上限（防上游形态变化导致死循环）。 */
const MAX_POW_ATTEMPTS_PER_QUESTION = 20_000_000

/** 一次签到的总尝试预算（所有题合计）。现网实测 c=50/s=32/d=3 约 0.2s。 */
const MAX_POW_ATTEMPTS_TOTAL = 5_000_000

/** 订阅档位只认这三个值，其余一律当「档位未知」（不猜）。 */
export const PLAN_LABELS = Object.freeze({ basic: "Basic", pro: "Pro", ultra: "Ultra" })

/** 每日额度的档位 → 计费 token 上限。 */
export const PLAN_DAILY_LIMIT = Object.freeze({ basic: 10_000_000, pro: 100_000_000, ultra: 300_000_000 })

/**
 * 把用户可能粘贴的 cookie 串归一成可以直接放进 `Cookie` 头的值。
 * 通用实现在 src/platform-http.mjs；这里只绑定本平台的 cookie 名。
 */
export function normalizeCookie(raw, cookieName) {
  return normalizeCookieBase(raw, [cookieName], cookieName)
}

/** 从凭据里取归一化后的 cookie；没有则 undefined。 */
export function cookieOf(credential, cookieName) {
  return cookieOfBase(credential, [cookieName], cookieName)
}

/** 该失败是「会话还没生效」（401/403），而不是真的出错。 */
export const isSessionExpiredError = isSessionPendingError

// 通用件原样透出：调用方与测试一直从这里取，不需要知道它搬去了 platform-http。
export { describeFailure, platformRequest, unwrapEnvelope }

/**
 * 用网页会话 cookie 换一对网关凭据。
 *
 * 上游：`POST /api/v1/users/ohmyagent/api-keys`（body `{}`，Cookie 认证），
 * 成功回 `{ id, api_key, signing_secret, created_at }`。
 *
 * ⚠ 返回里的 `id` 是「这把 Key 的记录 id」，**不是平台用户 id** —— 同一账号
 * 每次兑换都会变。稳定的 `user_id` 必须走 fetchProfile。
 *
 * ⚠ 兑换每次都签发新的一对（上游没有幂等键），只在登录流程里调一次。
 */
export async function exchangeSessionForKey(cookie, site, { fetchImpl = fetch, timeoutMs = 30_000 } = {}) {
  const normalized = normalizeCookie(cookie, site.sessionCookie)
  if (normalized === undefined) return { ok: false, error: "未提供网页会话 cookie" }
  const response = await platformRequest(
    normalized,
    `${site.platformBaseUrl}/api/v1/users/ohmyagent/api-keys`,
    { method: "POST", body: {}, fetchImpl, timeoutMs },
  )
  if (!response.ok) return { ok: false, error: response.error }
  const unwrapped = unwrapEnvelope(response.data)
  if (!unwrapped.ok) return { ok: false, error: unwrapped.error }
  const readText = (value) => (typeof value === "string" ? value.trim() : "")
  const apiKey = readText(unwrapped.value.api_key)
  const signingSecret = readText(unwrapped.value.signing_secret)
  if (apiKey.length === 0 || signingSecret.length === 0) {
    return { ok: false, error: "平台未返回 api_key / signing_secret（上游形态可能已变）" }
  }
  return { ok: true, apiKey, signingSecret }
}

/**
 * 读平台用户资料：`GET /api/v1/users/status` → `data.user.{id,nickname}`。
 *
 * ⚠ 这是**稳定账号身份**的唯一来源（浏览器登录判重靠它）。失败不抛错：
 * 调用方拿到 undefined 时按「身份未知」处理，不能让一次辅助读数把登录判死。
 */
export async function fetchProfile(cookie, site, { fetchImpl = fetch, timeoutMs = 30_000 } = {}) {
  const normalized = normalizeCookie(cookie, site.sessionCookie)
  if (normalized === undefined) return undefined
  const response = await platformRequest(
    normalized,
    `${site.platformBaseUrl}/api/v1/users/status`,
    { method: "GET", fetchImpl, timeoutMs },
  )
  if (!response.ok) return undefined
  const unwrapped = unwrapEnvelope(response.data)
  if (!unwrapped.ok) return undefined
  const user = unwrapped.value.user
  if (user === null || typeof user !== "object") return {}
  const userId = typeof user.id === "string" && user.id.trim().length > 0 ? user.id.trim() : undefined
  // ⚠ 上游实际下发的字段是 `name`（2026-11-04 桌面会话实测：`{ id, name: "观猹员 0632", … }`），
  // 不是这里原先假设的 `nickname`。两个都认，再兜 `display_name` / `username`。
  // 取不到就是空串（卡片回退供应商名），**不要**拿 `id` 顶上当名字（那串 uuid 是身份，不是名字）。
  const nickname = ["nickname", "name", "display_name", "username"]
    .map((key) => user[key])
    .find((value) => typeof value === "string" && value.trim().length > 0)
    ?.trim()
  return {
    ...(userId === undefined ? {} : { userId }),
    ...(nickname === undefined ? {} : { nickname }),
  }
}

/**
 * 读钱包：`GET /api/v1/users/wallet`。
 *
 * 单位是**千分之一积分**（网页前端 /1000 显示）。`balance` 缺失必须判失败，
 * 不得回落成 0 —— 0 的语义是「已用光」。
 */
export async function fetchWallet(cookie, site, { fetchImpl = fetch, timeoutMs = 10_000 } = {}) {
  const normalized = normalizeCookie(cookie, site.sessionCookie)
  if (normalized === undefined) {
    return { ok: false, error: "未配置会话（session_cookie）—— 余额 / 额度 / 签到接口只认网页登录态，请用「浏览器登录」添加账号" }
  }
  const response = await platformRequest(
    normalized,
    `${site.platformBaseUrl}/api/v1/users/wallet`,
    { method: "GET", fetchImpl, timeoutMs },
  )
  if (!response.ok) return { ok: false, error: response.error }
  const unwrapped = unwrapEnvelope(response.data)
  if (!unwrapped.ok) return { ok: false, error: unwrapped.error }
  const raw = unwrapped.value
  const milli = readNumber(raw.balance)
  if (milli === undefined) return { ok: false, error: "钱包报文里没有 balance 字段（上游形态可能已变）" }
  const dailyTokenBalance = readNumber(raw.daily_token_balance)
  const dailyTokenLimit = readNumber(raw.daily_token_limit)
  return {
    ok: true,
    balance: Math.round(milli) / 1000,
    ...(dailyTokenBalance === undefined ? {} : { dailyTokenBalance }),
    ...(dailyTokenLimit === undefined ? {} : { dailyTokenLimit }),
  }
}

/** 交易流水的用途种类里，算「消耗」的那些一律以 `_consumption` 结尾。 */
const CONSUMPTION_KIND = /_consumption$/

/** 交易流水分页大小（与网页控制台一致）。 */
const TRANSACTION_PAGE_SIZE = 50

/** 「今日消耗」最多翻几页 —— 只用来防死循环（上游 `has_next_page` 恒 true 时），不是正常路径。 */
const TRANSACTION_MAX_PAGES = 5

/**
 * 读今天的消耗：扣了多少积分、多少次调用。
 *
 * 上游：`GET /api/v1/users/wallet/transaction?page=1&page_size=50`
 * → `data.transactions[]`，按 `created_at`（unix 秒）**倒序**（最新在前）。
 * `amount` 的单位是**千分之一积分**（与 `fetchWallet` 的 `balance` 同一口径，/1000 才是积分）。
 *
 * 只算「消耗」：用途种类以 `_consumption` 结尾（`model_consumption` /
 * `vm_consumption` / `mcp_tool_consumption`）。签到（`checkin`）、邀请奖励
 * （`invitation_reward`）、注册奖励（`signup_bonus`）、兑换码（`voucher_exchange`）、
 * 订阅类都是**进账**，算进去就不是「今日消耗」了。
 *
 * 「今天」按**本地日历日**零点算（与百智云那套 `fetchUsage` 同一口径）——
 * 用 UTC 会把北京时间 00:00–08:00 的消耗算成昨天。
 *
 * 任何失败都返回 `{ ok: false, error }`，**绝不抛**：这只是额度卡片上的一行附加信息，
 * 不该让整个额度面板报错（调用方拿到 ok:false 静默跳过）。
 */
export async function fetchTodaySpend(
  cookie,
  site,
  { fetchImpl = fetch, timeoutMs = 10_000, now = () => new Date(), maxPages = TRANSACTION_MAX_PAGES } = {},
) {
  const normalized = normalizeCookie(cookie, site.sessionCookie)
  if (normalized === undefined) return { ok: false, error: "未配置会话（session_cookie）" }

  // 本地日历日零点：`new Date(y, m, d)` 走的是本地时区（不是 UTC）。
  const current = now()
  const startOfDay = new Date(current.getFullYear(), current.getMonth(), current.getDate())
  const since = Math.floor(startOfDay.getTime() / 1000)

  const pageLimit = Number.isFinite(Number(maxPages)) && Number(maxPages) > 0
    ? Math.floor(Number(maxPages))
    : 1

  let milli = 0
  let calls = 0
  try {
    for (let page = 1; page <= pageLimit; page += 1) {
      const response = await platformRequest(
        normalized,
        `${site.platformBaseUrl}/api/v1/users/wallet/transaction?page=${page}&page_size=${TRANSACTION_PAGE_SIZE}`,
        { method: "GET", fetchImpl, timeoutMs },
      )
      if (!response.ok) return { ok: false, error: response.error }
      const unwrapped = unwrapEnvelope(response.data)
      if (!unwrapped.ok) return { ok: false, error: unwrapped.error }
      const list = unwrapped.value.transactions
      if (!Array.isArray(list)) {
        return { ok: false, error: "交易流水报文里没有 transactions 数组（上游形态可能已变）" }
      }

      let reachedEarlierDay = false
      for (const record of list) {
        if (record === null || typeof record !== "object") {
          return { ok: false, error: "交易流水里有一条不是对象（上游形态可能已变）" }
        }
        const createdAt = readNumber(record.created_at)
        if (createdAt === undefined) {
          return { ok: false, error: "交易流水里有一条没有 created_at（上游形态可能已变）" }
        }
        // 倒序：第一条比今天更早的记录之后只会更早 —— 就地停，不再往下算、也不再翻页。
        if (createdAt < since) {
          reachedEarlierDay = true
          break
        }
        const kind = typeof record.kind === "string" ? record.kind.trim() : ""
        if (!CONSUMPTION_KIND.test(kind)) continue
        const amount = readNumber(record.amount)
        if (amount === undefined) {
          return { ok: false, error: `交易流水里的消耗记录没有 amount 字段（kind=${kind}，上游形态可能已变）` }
        }
        // 千分之一积分 → 积分。上游实测给的是正数；取绝对值只是防它某天改成
        // 「负数表示扣减」时把「今日消耗」显示成负的。
        milli += Math.abs(amount)
        // 调用次数只数模型调用；vm / mcp 工具那些消耗算钱，不算「次调用」。
        if (kind === "model_consumption") calls += 1
      }
      if (reachedEarlierDay) break
      // 没有明确的 `has_next_page: true` 就当到底了（缺字段时宁可不翻，也不猜）。
      const pageInfo = unwrapped.value.page
      if (pageInfo === null || typeof pageInfo !== "object" || pageInfo.has_next_page !== true) break
    }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }

  return {
    ok: true,
    spend: {
      // 千分之一积分 → 积分，四舍五入到 3 位小数（与卡片上的显示同口径）。
      credit: Math.round(milli) / 1000,
      calls,
    },
  }
}

/** 读订阅档位：`GET /api/v1/users/subscription`。辅助读数，失败返回 undefined。 */
export async function fetchPlan(cookie, site, { fetchImpl = fetch, timeoutMs = 10_000 } = {}) {
  const normalized = normalizeCookie(cookie, site.sessionCookie)
  if (normalized === undefined) return undefined
  const response = await platformRequest(
    normalized,
    `${site.platformBaseUrl}/api/v1/users/subscription`,
    { method: "GET", fetchImpl, timeoutMs },
  )
  if (!response.ok) return undefined
  const unwrapped = unwrapEnvelope(response.data)
  if (!unwrapped.ok) return undefined
  const plan = typeof unwrapped.value.plan === "string" ? unwrapped.value.plan.trim().toLowerCase() : ""
  return plan === "basic" || plan === "pro" || plan === "ultra" ? plan : undefined
}

/**
 * 推断账号的订阅档位：`basic` / `pro` / `ultra`，拿不到就是 `undefined`。
 *
 * 两级来源，按可信度排：
 *
 * 1. `GET /api/v1/users/subscription` 的 `plan`（明确的说法，最可信）；
 * 2. 该端点不给 plan 时（2026-11-04 国内站实测返回 undefined），用钱包的
 *    `daily_token_limit` 反推 —— 三档的日额度是固定的 10M / 100M / 300M，
 *    见 `PLAN_DAILY_LIMIT`。数值对不上就不猜。
 *
 * 用途只有一个：把模型目录收窄到这个账号真能吃的额度池（`filterByTier`）。
 * 拿不到档位时**宁可不过滤**，也不要把列表清空。
 */
export async function resolveTier(cookie, site, { fetchImpl = fetch } = {}) {
  const plan = await fetchPlan(cookie, site, { fetchImpl })
  if (plan !== undefined) return plan
  const wallet = await fetchWallet(cookie, site, { fetchImpl })
  if (!wallet.ok) return undefined
  const limit = wallet.dailyTokenLimit
  if (typeof limit !== "number" || !Number.isFinite(limit)) return undefined
  const hit = Object.entries(PLAN_DAILY_LIMIT).find(([, daily]) => daily === limit)
  return hit?.[0]
}

/**
 * 读签到状态：`GET /api/v1/users/wallet/checkin` → `{ checked_in: boolean }`。
 *
 * 上游只给一个布尔，没有连续天数、没有奖励金额、没有活动期 —— 不编造。
 */
export async function fetchCheckinStatus(cookie, site, { fetchImpl = fetch, timeoutMs = 10_000 } = {}) {
  const normalized = normalizeCookie(cookie, site.sessionCookie)
  if (normalized === undefined) return null
  const response = await platformRequest(
    normalized,
    `${site.platformBaseUrl}/api/v1/users/wallet/checkin`,
    { method: "GET", fetchImpl, timeoutMs },
  )
  if (!response.ok) return null
  const unwrapped = unwrapEnvelope(response.data)
  if (!unwrapped.ok) return null
  return { todayCheckedIn: unwrapped.value.checked_in === true }
}

/**
 * 读「今天的签到奖励到底给了多少」。
 *
 * 为什么必须单独读：签到接口只回 `{checked_in:true}`，**不给金额**。而插件第二次
 * 调用走的是 `already-claimed` 分支，那条路以前直接说「今天已经签到过了」，
 * 卡片上就没有数字 —— 但流水里明明躺着一条 `kind=checkin`。
 * 用户看到的是「国际站 +100、国内站什么都没有」，误以为国内站不给积分。
 *
 * 2026-12-09 实测（翻完两站全部流水）：
 *   国内站 17 条、国际站 12 条，每条 `amount=100000`（千分之一积分）= 100 积分，
 *   remark 分别是「每日签到奖励 100 积分」/「Daily check-in reward: 100 credits」。
 *
 * ⚠ 流水接口**每页只给 10 条**（page_size 传 50/200 都一样，2026-12-09 实测），
 * 所以必须翻页；翻到「已经早于今天」就停，不做无上限的翻页。
 *
 * @returns {Promise<number|undefined>} 今天的签到积分；没签到 / 读不到 → undefined
 */
export async function fetchTodayCheckinCredit(cookie, site, { fetchImpl = fetch, timeoutMs = 10_000, now = new Date(), maxPages = 40 } = {}) {
  const normalized = normalizeCookie(cookie, site.sessionCookie)
  if (normalized === undefined) return undefined
  const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime() / 1000
  for (let page = 1; page <= maxPages; page += 1) {
    const response = await platformRequest(
      normalized,
      `${site.platformBaseUrl}/api/v1/users/wallet/transaction?page=${page}&page_size=50`,
      { method: "GET", fetchImpl, timeoutMs },
    )
    if (!response.ok) return undefined
    const unwrapped = unwrapEnvelope(response.data)
    if (!unwrapped.ok) return undefined
    const transactions = Array.isArray(unwrapped.value?.transactions) ? unwrapped.value.transactions : []
    if (transactions.length === 0) return undefined
    let oldest = Number.POSITIVE_INFINITY
    for (const transaction of transactions) {
      const at = Number(transaction?.created_at)
      if (Number.isFinite(at) && at < oldest) oldest = at
      if (transaction?.kind !== "checkin") continue
      if (!Number.isFinite(at) || at < dayStart) return undefined
      const amount = Number(transaction?.amount)
      // amount 的单位是千分之一积分（100000 = 100 积分）。
      if (Number.isFinite(amount) && amount > 0) return Math.round(amount) / 1000
    }
    // 这一页最老的记录已经早于今天 ⇒ 今天不会有签到流水了。
    if (oldest < dayStart) return undefined
    if (unwrapped.value?.page?.has_next_page === false) return undefined
  }
  return undefined
}

// ── PoW 验证题 ────────────────────────────────────────────────────────

/** FNV-1a 32 位。 */
function fnv1a32(data) {
  let hash = 2166136261
  for (let index = 0; index < data.length; index += 1) {
    hash ^= data.charCodeAt(index)
    hash = Math.imul(hash, 16777619) >>> 0
  }
  return hash >>> 0
}

/**
 * 由 seed 派生 `length` 位十六进制串（平台的 xorshift32 变体）。
 *
 * 每轮产出 8 位十六进制，拼够长度后截断 —— 与平台前端
 * `out.push(f"{state:08x}")` + `"".join(out)[:length]` 同义。
 * 每步都要 `>>> 0`：JS 位运算结果是有符号 32 位，不转无符号会让 toString(16) 带负号。
 */
export function prng(seed, length) {
  let state = fnv1a32(seed)
  let out = ""
  while (out.length < length) {
    state = (state ^ ((state << 13) >>> 0)) >>> 0
    state = (state ^ (state >>> 17)) >>> 0
    state = (state ^ ((state << 5) >>> 0)) >>> 0
    out += state.toString(16).padStart(8, "0")
  }
  return out.slice(0, length)
}

/**
 * 解一道题：找最小的 `n`，使 `sha256(salt + n)` 的十六进制前缀等于 `target`。
 *
 * ⚠ 比较口径是**十六进制前缀**（`digest.startsWith(target)`），不是「前
 * target.length/2 个字节」—— 上游前端那份字节比较的 fallback 对奇数 d 会少
 * 比较半个字节，照抄会被 redeem 判 `invalid solutions`。
 */
function solveOne(salt, target, budget) {
  for (let n = 0; n < MAX_POW_ATTEMPTS_PER_QUESTION; n += 1) {
    budget.remaining -= 1
    if (budget.remaining < 0) {
      throw new Error(
        `签到验证题累计求解超过 ${MAX_POW_ATTEMPTS_TOTAL} 次（target=${target}，`
        + "上游可能提高了难度）—— 已放弃本次签到，请稍后重试",
      )
    }
    const digest = createHash("sha256").update(salt + String(n)).digest("hex")
    if (digest.startsWith(target)) return n
  }
  throw new Error(
    `签到验证题求解超过 ${MAX_POW_ATTEMPTS_PER_QUESTION} 次仍未命中（target=${target}，`
    + "上游可能提高了难度）—— 已放弃本次签到，请稍后重试",
  )
}

/**
 * 解整个挑战：返回 `count` 个解（顺序与题号一致，不能排序或去重）。
 *
 * 第 `i` 题（从 0 开始）的两个派生种子：
 * - `target = prng(token + (i+1) + "d", targetLength)`
 * - `salt   = prng(token + (i+1),        saltLength)`
 */
export function solveChallenge(token, challenge, budget = { remaining: MAX_POW_ATTEMPTS_TOTAL }) {
  const solutions = []
  for (let index = 0; index < challenge.count; index += 1) {
    const ordinal = index + 1
    const target = prng(`${token}${ordinal}d`, challenge.targetLength)
    const salt = prng(`${token}${ordinal}`, challenge.saltLength)
    solutions.push(solveOne(salt, target, budget))
  }
  return solutions
}

/** 同 solveChallenge，但每解完一题让出一次事件循环（不冻结宿主）。 */
export async function solveChallengeYielding(token, challenge, budget = { remaining: MAX_POW_ATTEMPTS_TOTAL }) {
  const solutions = []
  for (let index = 0; index < challenge.count; index += 1) {
    const ordinal = index + 1
    const target = prng(`${token}${ordinal}d`, challenge.targetLength)
    const salt = prng(`${token}${ordinal}`, challenge.saltLength)
    solutions.push(solveOne(salt, target, budget))
    await new Promise((resolve) => setImmediate(resolve))
  }
  return solutions
}

/** 读挑战报文（`{ token, challenge: { c, s, d } }`）。 */
function readChallenge(data) {
  if (data === null || typeof data !== "object") {
    return { error: "签到验证题报文不是对象（上游形态可能已变）" }
  }
  const token = typeof data.token === "string" ? data.token.trim() : ""
  if (token.length === 0) return { error: "签到验证题报文里没有 token（上游形态可能已变）" }
  const challenge = data.challenge
  if (challenge === null || typeof challenge !== "object") {
    return { error: "签到验证题报文里没有 challenge（上游形态可能已变）" }
  }
  const count = readNumber(challenge.c)
  const saltLength = readNumber(challenge.s)
  const targetLength = readNumber(challenge.d)
  if (count === undefined || saltLength === undefined || targetLength === undefined) {
    return { error: "签到验证题的 c/s/d 字段缺失或不是数字（上游形态可能已变）" }
  }
  // 这些数字直接决定本地计算量：上游一旦给错（例如 c=10^9），不加闸门就是一次
  // 卡死整个宿主事件循环的长任务。
  if (count < 1 || count > 500 || saltLength < 1 || saltLength > 256 || targetLength < 1 || targetLength > 16) {
    return { error: `签到验证题参数超出合理范围（c=${count}, s=${saltLength}, d=${targetLength}）` }
  }
  return { token, challenge: { count: Math.floor(count), saltLength: Math.floor(saltLength), targetLength: Math.floor(targetLength) } }
}

/** 从 redeem 响应里取验证 token（形如 `<8hex>:<15hex>`）。 */
function readCaptchaToken(data) {
  if (data === null || typeof data !== "object") return undefined
  if (data.success === false) return undefined
  const token = typeof data.token === "string" ? data.token.trim() : ""
  return token.length === 0 ? undefined : token
}

/** 从签到响应里 best-effort 取「本次到账积分」；只认明确的奖励字段名。 */
function readRewardedCredit(data) {
  if (data === null || typeof data !== "object") return undefined
  for (const key of ["credit", "credits", "reward", "reward_credit", "amount", "points"]) {
    const value = readNumber(data[key])
    if (value !== undefined && value > 0) return value
  }
  return undefined
}

/**
 * 一键签到：challenge → 本地求解 → redeem → checkin。
 *
 * 先 GET 判 `checked_in`：已签则直接回 already-claimed，不发任何写请求。
 *
 * 奖励金额：优先读响应；响应里没有（真机就是这样）就用「签到前后余额差」；
 * 两次读余额有一次失败才回落 0，绝不编造一个「100」。
 */
export async function claimCheckin(credential, site, options = {}) {
  const cookie = cookieOf(credential, site.sessionCookie)
  if (cookie === undefined) {
    return {
      kind: "failed",
      message: "未配置会话（session_cookie）—— 签到接口只认网页登录态，请用「浏览器登录」添加账号",
    }
  }
  const base = site.platformBaseUrl
  const fetchImpl = options.fetchImpl ?? fetch
  const timeoutMs = options.timeoutMs ?? 10_000
  try {
    const status = await fetchCheckinStatus(cookie, site, { fetchImpl, timeoutMs })
    if (status !== null && status.todayCheckedIn) {
      // 已经签过：把**今天实际到账的**积分读出来，别只说一句「签过了」。
      // 读不到（流水被清 / 今天其实是别的途径签的）就维持旧文案，不编数字。
      const credit = await fetchTodayCheckinCredit(cookie, site, { fetchImpl, timeoutMs }).catch(() => undefined)
      return {
        kind: "already-claimed",
        ...(credit === undefined ? {} : { credit, unit: "credit" }),
        message: credit === undefined ? "今天已经签到过了" : `今天已经签到过了（+${credit} 积分）`,
      }
    }
    const walletBefore = await fetchWallet(cookie, site, { fetchImpl, timeoutMs })

    const challengeResult = await platformRequest(
      cookie,
      `${base}/api/v1/public/captcha/challenge`,
      { method: "POST", body: {}, fetchImpl, timeoutMs },
    )
    if (!challengeResult.ok) {
      return { kind: "failed", message: `获取签到验证题失败：${challengeResult.error}` }
    }
    const challengeEnvelope = unwrapEnvelope(challengeResult.data)
    if (!challengeEnvelope.ok) {
      return { kind: "failed", message: `获取签到验证题失败：${challengeEnvelope.error}` }
    }
    const challenge = readChallenge(challengeEnvelope.value)
    // 题面形状不认识 / 参数越界 = 上游改了验证题形态。这不是「签到失败」，
    // 而是自动签到这条路当下走不通 —— 判 captcha，让用户去官方页面手动签。
    if ("error" in challenge) return { kind: "captcha", message: challenge.error }

    let solutions
    try {
      solutions = await solveChallengeYielding(challenge.token, challenge.challenge)
    } catch (error) {
      // 预算打穿同属「验证题形态变了」，不该让用户以为账号有问题。
      return { kind: "captcha", message: error instanceof Error ? error.message : String(error) }
    }

    const redeemResult = await platformRequest(
      cookie,
      `${base}/api/v1/public/captcha/redeem`,
      { method: "POST", body: { token: challenge.token, solutions }, fetchImpl, timeoutMs },
    )
    if (!redeemResult.ok) {
      return { kind: "failed", message: `提交签到验证答案失败：${redeemResult.error}` }
    }
    const redeemEnvelope = unwrapEnvelope(redeemResult.data)
    if (!redeemEnvelope.ok) {
      return { kind: "failed", message: `提交签到验证答案失败：${redeemEnvelope.error}` }
    }
    const captchaToken = readCaptchaToken(redeemEnvelope.value)
    if (captchaToken === undefined) {
      return { kind: "captcha", message: "签到验证没有通过（redeem 响应里没有 token）—— 可能是验证题已过期，请重试一次" }
    }

    const checkinResult = await platformRequest(
      cookie,
      `${base}/api/v1/users/wallet/checkin`,
      { method: "POST", body: { captcha_token: captchaToken }, fetchImpl, timeoutMs },
    )
    if (!checkinResult.ok) {
      return { kind: "failed", message: `签到失败：${checkinResult.error}` }
    }
    const checkinEnvelope = unwrapEnvelope(checkinResult.data)
    const responseCredit = checkinEnvelope.ok ? readRewardedCredit(checkinEnvelope.value) : undefined
    let measuredCredit
    if (responseCredit === undefined && walletBefore.ok) {
      const walletAfter = await fetchWallet(cookie, site, { fetchImpl, timeoutMs })
      if (walletAfter.ok) {
        const delta = walletAfter.balance - walletBefore.balance
        const normalized = Math.round(delta * 1000) / 1000
        if (normalized > 0) measuredCredit = normalized
      }
    }
    const credited = responseCredit ?? measuredCredit
    if (credited !== undefined) return { kind: "claimed", credit: credited, unit: "credit" }
    return {
      kind: "claimed",
      credit: 0,
      message: "签到成功（上游不返回积分数量，请查看刷新后的余额）",
    }
  } catch (error) {
    return { kind: "failed", message: error instanceof Error ? error.message : String(error) }
  }
}
