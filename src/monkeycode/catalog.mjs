// MonkeyCode 的模型目录：平台下发的 45 条实时清单 + 本地缓存。
//
// ## 为什么不能只靠内置表
//
// 2026-11-04 实测 `GET /api/v1/users/models`（cookie 认证）返回 45 条，每条长这样：
//
//   { id: "<uuid>", provider: "BaiZhiCloud", model: "monkeycode-pro/hy3",
//     access_level: "pro", context_limit: 200000, output_limit: 32000,
//     support_image: false, thinking_enabled: true, interface_type: "anthropic",
//     is_hidden: true/false, is_free: false }
//
// 三个关键事实：
// 1. **请求体里的 `model` 必须是这个 UUID**，不是 `deepseek-v4-pro` 这种名字 ——
//    用名字打网关会回「模型不存在或无权访问」（502）。
// 2. 上下文是 **200000**，不是我们早先记的 1M。
// 3. `is_hidden: true` 的有 20 条（内部/未上架），不该显示给用户。
//
// ## 为什么目录不能现拉
//
// magpie 在**登录刚完成**的那一刻调 `provider.models`，对这次调用有时间上限；
// 在里面做网络请求会变成「已登录但 magpie 无法列出它」（2026-11-04 真机事故）。
// 所以：**拉取在后台做，钩子只读缓存**。

import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

// UA 只从 platform-http 取一份（目录、平台 REST、网关共用同一条），见那里的注释。
import { UA } from "../platform-http.mjs"

/**
 * 已知的真实窗口下限：实测 500K token 的请求照样 200，DeepSeek v4 系列是 1M。
 * 平台标的 200K 只是配置值，照它报会让 agent 提前丢上下文。
 */
export const KNOWN_CONTEXT = 1_048_576

/** 缓存多久算过期（毫秒）。 */
export const CATALOG_TTL_MS = 6 * 60 * 60 * 1000

/**
 * 缓存文件位置（按 provider 分开：国内站与国际站的目录不同）。
 *
 * `MAGPIE_MONKEYCODE_CACHE_DIR` 只给单测用 —— 否则测试会读到开发机上真实的
 * 账号缓存（那里面可能是「探测后全不可用 ⇒ 空表」），断言就随机器状态飘。
 */
export function catalogPath(providerId) {
  const dir = process.env.MAGPIE_MONKEYCODE_CACHE_DIR ?? join(homedir(), ".cache", "magpie")
  return join(dir, `monkeycode-models-${providerId}.json`)
}

/** 模型品牌的美化写法（平台给的是 `glm-5.3-flash` 这种小写串）。 */
const BRANDS = Object.freeze({
  glm: "GLM",
  qwen: "Qwen",
  deepseek: "DeepSeek",
  kimi: "Kimi",
  minimax: "MiniMax",
  hy: "HY",
  gpt: "GPT",
  claude: "Claude",
})

/**
 * 档位前缀 → 中文标签。没前缀的表示「不走额度、直接扣积分」，就不加后缀。
 *
 * ⚠ 三档**不是三个独立额度池**（2026-11-09 核实，见 docs/monkeycode-model-billing.md §2）：
 * `GET /api/v1/users/wallet` 只下发一对 `daily_token_balance` / `daily_token_limit`
 * （一个账号一个当日额度读数），前缀决定的是「能用哪些模型」（模型范围），
 * 平台前端也是这个口径（`ja()` 取前缀、`Im()` 按 plan 判权限）。
 * 日额度耗尽后三档一律默认自动转扣积分（平台「额度耗尽后消耗积分」开关，默认开），
 * 所以名字里该说的是「这条吃不吃日额度」，不是「基础/专业/旗舰」。
 */
const TIERS = Object.freeze({
  "monkeycode-basic": "每日额度",
  "monkeycode-pro": "每日额度",
  "monkeycode-ultra": "每日额度",
})

/**
 * 把平台的原样标识翻成人能读的名字。
 *
 * 平台给的是 `<档位>/<模型>`：`monkeycode-basic/glm-5.3-flash`、`qwen3.6-plus`…
 * 同一个模型会在不同档位各出现一条（`deepseek-flash` 有三条：无前缀 / basic / pro），
 * 那是**同一个模型的三个入口**（档位前缀决定能不能用、走不走日额度），不是三个额度池 ——
 * 无前缀那条与档位那条在 `filterByTier()` 里会被去重（同 base 只留档位那条）。
 *
 * @param {string} raw 平台给的 model 字段
 * @returns {string} 例如 `GLM-5.3-Flash · 每日额度`
 */
/**
 * 显示名覆盖表：平台下发的 model 名里没有版本号，而用户需要知道自己在用什么。
 *
 * 判据不是「猜」，是**与 DeepSeek 官方 model id 一一对应**（2026-12-09 核对
 * models.dev 的 deepseek provider 条目）：
 *   · `deepseek-flash`     → DeepSeek V4.1 Flash 1017（released 2026-10-17）
 *   · `deepseek-v4-flash`  → DeepSeek V4 Flash（同名，无 1017 后缀）
 * 平台这两个 id 与官方同名，所以直接补上官方版本名。
 *
 * ⚠ 表里只放**有出处**的条目。拿不准的不要写进来 —— 名字写错比不写更糟。
 */
const DISPLAY_NAME_OVERRIDES = Object.freeze({
  "deepseek-flash": "DeepSeek-V4.1-Flash",
  "deepseek-v4-flash": "DeepSeek-V4-Flash",
})

/**
 * 把平台的原样标识翻成人能读的名字。
 *
 * ⚠ **不再往名字里写「· 每日额度 / · 积分」**（0.2.52 起）。计费方式改由 magpie 的
 * 倍率徽章表达（`1.0×`/`4.0×`，来自 `rate` 字段，见 `BASE_INPUT_PRICE`）：
 * 名字说模型是什么，徽章说它多贵，两件事不该挤在一个字符串里。
 * 早先的写法在 Basic 账号上尤其误导 —— 那个号根本没有每日额度，名字却写着「每日额度」。
 *
 * 平台给的是 `<档位>/<模型>`：`monkeycode-basic/glm-5.3-flash`、`qwen3.6-plus`…
 * 档位前缀只影响「这个号能不能用」，不进显示名。
 *
 * @param {string} raw 平台给的 model 字段
 * @returns {string} 例如 `GLM-5.3-Flash`、`DeepSeek-V4.1-Flash`
 */
export function prettyModelName(raw) {
  const text = String(raw ?? "").trim()
  if (text.length === 0) return ""
  const slash = text.indexOf("/")
  const base = slash > 0 ? text.slice(slash + 1) : text
  const override = DISPLAY_NAME_OVERRIDES[base]
  if (override !== undefined) return override
  // 品牌段大写、其余段首字母大写（数字段原样）。
  const parts = base.split("-").filter((part) => part.length > 0)
  // 第一段可能是「品牌+版本」连写：`qwen3.6`、`hy3`、`glm`。拆出字母前缀再映射。
  const head = parts.length > 0 ? parts[0] : base
  const matched = head.match(/^([A-Za-z]+)(.*)$/)
  const headBrand = matched
    ? (BRANDS[matched[1].toLowerCase()] ?? (matched[1].charAt(0).toUpperCase() + matched[1].slice(1))) + (matched[2] ?? "")
    : head
  const rest = parts.slice(1).map((part) => (/^[0-9]/.test(part) ? part : part.charAt(0).toUpperCase() + part.slice(1)))
  return [headBrand, ...rest].join("-")
}

/** magpie 侧的模型 id：只留 slug 字符（斜杠会被读成 provider 边界）。 */
function slugOf(raw) {
  return String(raw ?? "")
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
}

/**
 * 平台 `interface_type` → 走的端点。**这是唯一一处协议判定**，其它地方只读 `protocol`。
 *
 * 2026-12-09 实测（国际站 basic 账号，三条 Responses 模型全部流式/非流式 200）：
 *   · `anthropic`        → `<gateway>/messages`        （@ai-sdk/anthropic）
 *   · `openai_responses` → `<gateway>/responses`        （@ai-sdk/openai）
 *   · `openai_chat` / `openai_completions` → `<gateway>/chat/completions`
 *     （`openai_basic/qwen3.8-flash` 实测 200；平台目前不下发这一档，先认着）
 *
 * 未知取值返回 undefined ⇒ 该条目不进目录。**不猜**：一个没见过的协议名塞进
 * `npm` 只会让宿主在请求那一刻才炸。
 */
export function protocolOf(raw) {
  const type = typeof raw?.interface_type === "string" ? raw.interface_type.trim() : ""
  if (type === "" || type === "anthropic") return "anthropic"
  if (type === "openai_responses") return "openai_responses"
  if (type === "openai_chat" || type === "openai_completions") return "openai_chat"
  return undefined
}

/** 认识的协议取值（与 protocolOf 的输出一一对应）。读老缓存时拿它判合法性。 */
export const PROTOCOLS = Object.freeze(new Set(["anthropic", "openai_responses", "openai_chat"]))

/**
 * 倍率基准：平台 `input_price = 200` 的那批模型算 `1.0×`。
 *
 * ⚠ **不要用模板里 `MULT_BASE = 2000` 那套系数**（0.2.52 初版犯过这个错）。
 * 2000 是 alysis 那家「上游给点数」的换算约定，MonkeyCode 的 `input_price` 本来
 * 就是相对量：整张价目表只有 100 / 200 / 400 / 600 / 800 / 1000 六档，200 是
 * 覆盖最多模型的基准档。拿 200 当 1.0× 得到的 0.5× ~ 5.0× 才是「倍率」的意思。
 *
 * 依据（2026-12-09）：
 *   · `GET /api/v1/users/models/available` 逐模型下发 `input_price`（实测 26 行）；
 *   · 自建版同名字段 `input_credits_per_million_tokens`（chaitin/MonkeyAI
 *     `backend/internal/billing/service.go` 的 `Policy`），单位是「每百万 token 的积分」；
 *   · 流水反算量级对得上：`模型[deepseek-flash] 42 Tokens 用量` 扣 7（千分之一积分），
 *     `42 × 200 / 1e6 = 0.0084` 积分，同量级（平台按最小计费单位取整）。
 *
 * ⚠ 官方**没有**公开的「模型倍率」表（文档站全站「倍率」出现 0 次，前端 bundle 也没有）。
 * 真正的 `credit_multiplier` 只在自建版数据库里。所以这里给的是**按平台价目算出来的
 * 相对倍数**，不是平台自己宣称的倍率 —— 报告里必须这么写，别冒充官方口径。
 */
export const BASE_INPUT_PRICE = 200

/**
 * 拉「模型 → 每百万 token 积分单价」。
 *
 * 失败返回空 Map（倍率只是展示信息，拿不到就不标，绝不编一个数字）。
 *
 * @returns {Promise<Map<string, number>>} key 是平台 model 原值（带档位前缀的那种）
 */
export async function fetchPrices(cookie, site, { fetchImpl = fetch, timeoutMs = 15_000 } = {}) {
  const empty = new Map()
  if (typeof cookie !== "string" || cookie.trim().length === 0) return empty
  let response
  try {
    response = await fetchImpl(`${site.platformBaseUrl}/api/v1/users/models/available`, {
      method: "GET",
      headers: {
        cookie: cookie.trim(),
        accept: "application/json",
        referer: `${site.platformBaseUrl}/`,
        "user-agent": UA,
      },
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch {
    return empty
  }
  if (!response.ok) return empty
  let payload
  try {
    payload = await response.json()
  } catch {
    return empty
  }
  const body = payload?.data ?? payload
  const list = Array.isArray(body) ? body : []
  const prices = new Map()
  for (const row of list) {
    const name = typeof row?.name === "string" ? row.name.trim() : ""
    const price = Number(row?.input_price)
    if (name.length === 0 || !Number.isFinite(price) || price <= 0) continue
    // 同名多条时保留第一条（平台按权重排过）。
    if (!prices.has(name)) prices.set(name, price)
  }
  return prices
}

/**
 * 把平台返回的一条模型编译成缓存条目。
 * @returns {{ id: string, apiId: string, name: string, protocol: string, context: number, output: number, image: boolean, free: boolean, hidden: boolean } | undefined}
 */
export function entryOf(raw) {
  if (raw === null || typeof raw !== "object") return undefined
  const uuid = typeof raw.id === "string" ? raw.id.trim() : ""
  const upstream = typeof raw.model === "string" ? raw.model.trim() : ""
  if (uuid.length === 0 || upstream.length === 0) return undefined
  // 三种协议都收（2026-12-09 实测网关 `/messages`、`/responses`、`/chat/completions` 全通）。
  // 早先只收 anthropic，导致 Responses 那批「平台说有、插件看不见」。
  const protocol = protocolOf(raw)
  if (protocol === undefined) return undefined
  // ⚠ id 只取**上游模型名**，不带 `monkeycode-basic/` 这类档位前缀。
  // 原因：magpie 会拿这个 id 去推断「这是什么模型」，推断结果写进 providers-state.json
  // 的 `name` 并盖掉插件给的名字。带前缀的 id（`monkeycode-basic-deepseek-flash`）
  // 2026-12-09 实测被猜成 `GPT-5.1`、`monkeycode-basic-kimi-k2-5` 被猜成 `GPT-5` ——
  // 列表上就变成「GPT 挂在 DeepSeek 分组下」。去掉前缀后 id 与上游一致，宿主才对得上。
  // 档位撞名（同一 base 有 basic/pro 两条）由 fetchCatalog 加档位后缀区分。
  const id = slugOf(baseOf(upstream)) || slugOf(uuid)
  if (id.length === 0) return undefined
  const platformContext = Number.isFinite(Number(raw.context_limit)) ? Number(raw.context_limit) : 0
  // 平台的 context_limit 是**软配置**，不是硬限制：2026-11-04 实测
  // `monkeycode/deepseek-flash` 标的 200000，实际 240K、500K token 的请求都是 200。
  //
  // 既然平台老实不到底，这里**直接按 1M 报**（DeepSeek v4 系列的真实窗口）：
  // magpie 用这个值决定 agent 什么时候压缩上下文，报小了它会在 200K 就开始丢历史，
  // 而模型明明还能吃 —— 用户看到的就是「请求超出其 200K 上下文，已跳过」。
  // 想更保守可以设 MAGPIE_MONKEYCODE_CONTEXT_FLOOR（只抬不压）。
  //
  // ⚠ Responses 那批（gpt / grok / qwen-flash）**没有 1M 的实测证据**：抬到 1M 的
  // 代价是 agent 不压缩、上游回 400，而 400 在 magpie 里等于「这个模型不可用」。
  // 所以只对有过实测的 anthropic 通道抬，Responses 通道照平台值走。
  const floorEnv = Number(process.env.MAGPIE_MONKEYCODE_CONTEXT_FLOOR ?? "")
  const known = Number.isFinite(floorEnv) && floorEnv > 0 ? Math.max(floorEnv, KNOWN_CONTEXT) : KNOWN_CONTEXT
  const context = protocol === "anthropic" ? Math.max(platformContext, known) : platformContext
  const output = Number.isFinite(Number(raw.output_limit)) ? Number(raw.output_limit) : 0
  return {
    id,
    // ⚠⚠ 请求体里的 `model` 必须是**平台 model 字段的原值**（带档位前缀），
    // 不是这个 UUID。2026-11-04 实测：同一个模型传 UUID 回 403 Forbidden、
    // 传 `monkeycode-basic/glm-5.3-flash` 回 200（还带 SSE 正文）。
    // 早先把它当 UUID 用，导致 21 个模型「全部不可用」的假结论。
    apiId: upstream,
    uuid,
    // 缓存里存平台的原始串；显示名由 prettyModelName 在读取时算（改文案不用重新拉目录）。
    name: upstream,
    displayName: prettyModelName(upstream),
    protocol,
    context,
    output,
    image: raw.support_image === true,
    free: raw.is_free === true,
    // 平台标了 is_hidden 的条目 2026-12-09 实测**照样能调**
    // （`monkeycode-basic/deepseek-v4-flash` 流式/非流式都 200），
    // 所以不能当垃圾丢掉 —— 只记下来，由展示层决定要不要标「未上架」。
    hidden: raw.is_hidden === true,
  }
}

/**
 * 拉平台目录。失败返回 `{ ok: false }`，由调用方决定是否保留旧缓存。
 */
export async function fetchCatalog(cookie, site, { fetchImpl = fetch, timeoutMs = 20_000 } = {}) {
  if (typeof cookie !== "string" || cookie.trim().length === 0) return { ok: false, error: "没有网页会话" }
  let response
  try {
    response = await fetchImpl(`${site.platformBaseUrl}/api/v1/users/models`, {
      method: "GET",
      headers: {
        cookie: cookie.trim(),
        accept: "application/json",
        referer: `${site.platformBaseUrl}/`,
        "user-agent": UA,
      },
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
  if (!response.ok) return { ok: false, error: `平台目录返回 HTTP ${response.status}` }
  let payload
  try {
    payload = await response.json()
  } catch {
    return { ok: false, error: "平台目录不是 JSON" }
  }
  const body = payload?.data ?? payload
  const list = Array.isArray(body) ? body : (Array.isArray(body?.models) ? body.models : [])
  const models = []
  // id → entry。用 Map 而不是 Set：slug 撞了要能拿到原来那条判断「是不是同一个模型」。
  const seen = new Map()
  // 命名顺序：带档位的条目先占 base 名（`deepseek-flash`），无前缀的积分入口再让位
  // （`deepseek-flash-credit`）。不先排序的话谁先到谁占名，id 会随平台下发顺序漂 ——
  // 用户会看到 `gpt-5-5-ab32b3` 这种 uuid 尾巴。
  const tierRank = (raw) => {
    const tier = tierOf(typeof raw?.model === "string" ? raw.model : "")
    return tier === undefined ? 9 : (TIER_ORDER[tier] ?? 5)
  }
  const ordered = [...list].sort((a, b) => tierRank(a) - tierRank(b))
  for (const raw of ordered) {
    // ⚠ 不再跳过 `is_hidden`：2026-12-09 实测隐藏条目照样能调
    // （`monkeycode-basic/deepseek-v4-flash` 200），平台标 hidden 只是没上架展示。
    const entry = entryOf(raw)
    if (entry === undefined) continue
    const existing = seen.get(entry.id)
    if (existing !== undefined) {
      // 同一个 slug、同一个上游 id ⇒ 平台重复下发，取第一条（平台按权重排过）。
      if (existing.apiId === entry.apiId) continue
      // 档位冲突用档位后缀（`-pro` / `-basic`），无前缀的积分入口用 `-credit`；
      // 同后缀再撞才退回 uuid 前缀。可读性优先。
      const tier = tierOf(entry.apiId)
      const suffix = tier ?? "credit"
      let candidate = `${entry.id}-${suffix}`
      let n = 2
      while (seen.has(candidate)) candidate = `${entry.id}-${suffix}-${n++}`
      entry.id = candidate
    }
    seen.set(entry.id, entry)
    models.push(entry)
  }
  if (models.length === 0) return { ok: false, error: "平台目录里没有可用的模型" }
  return { ok: true, models }
}

/** 写缓存。`tier` 一并落盘：读的时候按它再筛一遍，刷新时也沿用它。 */
export function writeCatalog(providerId, models, { tier, fetchedAt = Date.now() } = {}) {
  const file = catalogPath(providerId)
  try {
    mkdirSync(join(file, ".."), { recursive: true })
    const payload = {
      fetchedAt,
      models,
      ...(tier === undefined ? {} : { tier }),
    }
    writeFileSync(file, `${JSON.stringify(payload, null, 2)}\n`)
    return true
  } catch {
    return false
  }
}

/**
 * 读缓存；没有或损坏返回 undefined。
 *
 * ⚠ `displayName` **在这里重算**，不用缓存里存的那份：缓存是先落盘的，文案改过之后
 * 老缓存里的旧标签（`· 基础档`）会一直顶在 magpie 的模型列表上，而这份缓存要 6 小时
 * 才过期（还得等平台上登录态可用）。显示名只由 `apiId` / `name` 决定，随时能重算 ——
 * 改文案不该要求用户重拉目录。
 */
export function readCatalog(providerId) {
  try {
    const parsed = JSON.parse(readFileSync(catalogPath(providerId), "utf8"))
    if (!Array.isArray(parsed?.models) || parsed.models.length === 0) return undefined
    const models = parsed.models.map((model) => {
      if (model === null || typeof model !== "object") return model
      const source = typeof model.apiId === "string" && model.apiId.trim().length > 0 ? model.apiId : model.name
      const displayName = prettyModelName(source)
      // 老缓存（0.2.50 之前）没有 protocol 字段 —— 那时候只收 anthropic，所以补默认值。
      // 少了这一步，升级后第一批请求会把 `undefined` 当 npm 用。
      const protocol = PROTOCOLS.has(model.protocol) ? model.protocol : "anthropic"
      const renameNeeded = displayName.length > 0 && displayName !== model.displayName
      if (!renameNeeded && protocol === model.protocol) return model
      return { ...model, ...(displayName.length > 0 ? { displayName } : {}), protocol }
    })
    return {
      fetchedAt: Number(parsed.fetchedAt) || 0,
      models,
      // 落盘时用的档位。读的时候再按它筛一遍（幂等），这样即使某次刷新没传
      // tier，也不会把 pro / ultra 又放回来。
      ...(typeof parsed.tier === "string" ? { tier: parsed.tier } : {}),
    }
  } catch {
    return undefined
  }
}

/**
 * 缓存是否过期：只看时间。
 *
 * ⚠ 别再拿「有没有 `usable` 字段」当判据（0.2.39 之前是）。探测已经默认关闭，
 * 新缓存根本不写 `usable` —— 那个条件会让**每一次** usage 都判定过期、每次都在
 * 后台重拉一遍，刚写好的收窄结果转眼被覆盖回「四类混列」（2026-11-04 真机：
 * 手工收窄到 2 条，两分钟后缓存又变回 4 条）。
 */
export function isStale(catalog, now = Date.now()) {
  if (catalog === undefined) return true
  return now - catalog.fetchedAt > CATALOG_TTL_MS
}


// ── 可用性探测：平台目录列的是「上架了什么」，不是「你这个号能用什么」──
//
// 2026-11-04 实测：通过百智云 SSO 新建的账号，目录里 21 条**全部 403 Forbidden**
// （账号 `teams: []`、没有任何订阅）。把 21 条原样列给用户 = 点哪个都失败。
// 所以拉完目录后用网关自己探一遍，只留真的能出字的那些。

/**
 * 探一条：发一个最小的真实请求，看网关认不认。
 *
 * 请求形状跟协议走（Responses 打 `/responses`、Chat 打 `/chat/completions`），
 * 打错端点会把一条能用的模型判成坏模型。
 *
 * @returns {Promise<boolean>} 只有真的 200 才算能用（403/404/超时一律不算）
 */
export async function probeModel(credential, site, model, { fetchImpl = fetch, timeoutMs = 20_000 } = {}) {
  return (await probeVerdict(credential, site, model, { fetchImpl, timeoutMs })) === "ok"
}

/** 探测结论分类 —— `absent` 才会被剔出列表。 */
export const VERDICTS = Object.freeze(new Set(["ok", "absent", "unknown"]))

/**
 * 探一条模型，回答「这个号到底能不能调它」，并区分**确定不能用**与**说不准**。
 *
 * 2026-12-09 实测（国内站 basic 账号，目录 44 条）：
 *   · 14 条 200；
 *   · 10 条回 `502 {"message":"模型不存在或无权访问"}` —— 平台目录列了，网关没这个模型；
 *   · 2 条回 403（`monkeycode-pro`、`glm-5` 这类档位占位条目）。
 *
 * 所以判据必须三分：
 *   ok       → 200
 *   absent   → 404 / 403 / 正文明确说「不存在 / 无权访问」 —— 列出来只会让人点了报错
 *   unknown  → 429、5xx、超时、网络错 —— **不许**删，一次抖动不该把好模型弄没
 *
 * @returns {Promise<"ok"|"absent"|"unknown">}
 */
export async function probeVerdict(credential, site, model, { fetchImpl = fetch, timeoutMs = 20_000 } = {}) {
  if (typeof credential?.access_token !== "string" || credential.access_token.length === 0) return "unknown"
  if (typeof credential?.signing_secret !== "string" || credential.signing_secret.length === 0) return "unknown"
  const { createHmac } = await import("node:crypto")
  const prompt = "ping"
  const signature = "v1=" + createHmac("sha256", credential.signing_secret).update(prompt, "utf8").digest("hex")
  const protocol = model.protocol ?? "anthropic"
  const apiId = model.apiId ?? model.api?.id ?? ""
  if (apiId.length === 0) return "unknown"
  const request = protocol === "openai_responses"
    ? {
      path: "/responses",
      body: { model: apiId, instructions: prompt, input: [{ role: "user", content: [{ type: "input_text", text: "hi" }] }], max_output_tokens: 1, stream: false },
    }
    : protocol === "openai_chat"
      ? {
        path: "/chat/completions",
        body: { model: apiId, messages: [{ role: "system", content: prompt }, { role: "user", content: "hi" }], max_tokens: 1, stream: false },
      }
      : {
        path: "/messages",
        body: { model: apiId, system: prompt, messages: [{ role: "user", content: "hi" }], max_tokens: 1, stream: true },
      }
  try {
    const response = await fetchImpl(`${site.gatewayBaseUrl}${request.path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: protocol === "anthropic" ? "text/event-stream" : "application/json",
        "anthropic-version": "2023-06-01",
        "x-api-key": credential.access_token,
        "X-OhMyAgent-Signature": signature,
        // ⚠ 必须显式带官方 UA：不设就是透传宿主的 `magpie/<version>`，上游网关按
        // `<产品名>/<版本>` 认第三方客户端 ⇒ 403 TM.00000001（AGENTS 坑 30）。
        // 同一文件的 fetchCatalog / fetchPrices 都带了，这里漏过一次，后果见下面的 403 判据。
        "user-agent": UA,
      },
      body: JSON.stringify(request.body),
      signal: AbortSignal.timeout(timeoutMs),
    })
    const text = await response.text().catch(() => "")
    if (response.status === 200) return "ok"
    // ⚠ 凭据 / 签名 / 风控类 403 与「模型不存在」共用 403 —— 判成 absent 会把
    // **整个目录**删空（凭据过期时每条都 403，每一条都 absent）。这类必须是 unknown，
    // 与 loader 侧 modelErrorAs404「只有 invalid ohmyagent request 才透传 403」同一套判据。
    if (response.status === 403 && /invalid ohmyagent request|signature|invalid api key|unauthori[sz]ed|TM\.\d+/i.test(text)) return "unknown"
    if (response.status === 403 || response.status === 404) return "absent"
    if (/不存在|无权访问|not_found|no access|model not found/i.test(text)) return "absent"
    return "unknown"
  } catch {
    return "unknown"
  }
}

/**
 * 批量探测（并发 4），把结论写进条目。
 *
 * `verdict` 会跟着目录缓存落盘，所以一个刷新周期（6 小时）只花一轮探测的钱。
 *
 * @returns {Promise<Array<object>>} 每条加上 `verdict`
 */
export async function probeCatalog(credential, site, models, { concurrency = 4, probe, fetchImpl = fetch, timeoutMs = 20_000 } = {}) {
  const judge = typeof probe === "function"
    ? async (model) => {
      const value = await probe(credential, site, model).catch(() => false)
      if (value === true) return "ok"
      if (typeof value === "string" && VERDICTS.has(value)) return value
      return "unknown"
    }
    // ⚠ fetchImpl / timeoutMs 必须透传：probeVerdict 默认走全局 fetch，
    // 注入的假上游对探测无效（测试测不到真行为），真机上也会绕过代理 / 超时配置。
    : (model) => probeVerdict(credential, site, model, { fetchImpl, timeoutMs })
  const out = []
  for (let i = 0; i < models.length; i += concurrency) {
    const batch = models.slice(i, i + concurrency)
    const results = await Promise.all(batch.map(async (model) => ({
      ...model,
      verdict: await judge(model).catch(() => "unknown"),
    })))
    out.push(...results)
  }
  return out
}

/**
 * 订阅档位 → 能用的模型范围。数字越大越贵（也越宽）。
 *
 * 平台的目录是**按账号给的一份清单**，但它把同一个模型按档位前缀各列一条
 * （`monkeycode-basic/x` `monkeycode-pro/x` `monkeycode-ultra/x`）。basic 账号拿到
 * pro / ultra 那几条，选了就是 403 —— 用户看到的是「怎么这么多」，挨个试才发现
 * 一半用不了。所以按账号档位收窄：低档只看得到低档。
 *
 * ⚠ 前缀管的是**权限**，不是「三块各自独立的额度」：一个账号只有一个当日额度读数
 * （见 TIERS 的注释与 docs/monkeycode-model-billing.md §2/U5）。
 */
const TIER_ORDER = Object.freeze({ basic: 0, pro: 1, ultra: 2 })

/** 档位前缀。`baseOf()` 去掉它之后就是「同一个模型」的判据。 */
const TIER_PREFIX = /^monkeycode-(basic|pro|ultra)\//
/** 逃生阀：设成 `1` 就不隐藏无前缀孪生（仍保留档位权限过滤）。 */
const CREDIT_TWIN_OPT_OUT = "MAGPIE_MONKEYCODE_SHOW_CREDIT_TWINS"

/** 取档位名；无前缀（走积分）返回 undefined。 */
export function tierOf(apiId) {
  const hit = TIER_PREFIX.exec(String(apiId ?? ""))
  return hit === null ? undefined : hit[1]
}

/** 取 base 名：去掉档位前缀后的剩余串，用来判断「是不是同一个模型」。 */
function baseOf(apiId) {
  return String(apiId ?? "").replace(TIER_PREFIX, "")
}

/**
 * 隐藏「积分孪生」：同一个 base 既有档位条目又有无前缀条目时，只留档位那条。
 *
 * 应用场景（0.2.53 起）：`configModels` 在列模型前调用它。
 * 2026-12-09 实测国内站：`monkeycode-basic/deepseek-flash` 与 `deepseek-flash`
 * 两条的 access_level、input_price(200)、图片、思考开关、上下文**逐项相同**，
 * 只有 UUID 与创建时间差 129 秒 —— 是平台为「会员额度池 / 直接扣积分」建的同一模型
 * 两条计费记录。对 `daily_token_limit=0` 的账号两者完全等价，列两条只是让人选两次。
 *
 * 三条边界：
 * - 组内**没有**档位条目（无前缀那条是这条模型唯一入口）⇒ 原样保留；
 * - 组内有多条档位条目（档位未知未收窄 / 平台重复下发）⇒ 只留**最高档**；
 * - 顺序要求：必须在 `filterByTier()` 收窄**之后**调用 —— 先按 base 去重会把
 *   「basic 账号只有 ultra 孪生 + 无前缀」这种情形里唯一能用的那条也删掉。
 *
 * @param {Array<{ apiId?: string }>} models
 * @returns {Array<object>} 顺序保持不变
 */
export function hideCreditTwins(models) {
  if (process.env[CREDIT_TWIN_OPT_OUT] === "1") return models
  const groups = new Map()
  for (const model of models) {
    const base = baseOf(model?.apiId)
    const list = groups.get(base)
    if (list === undefined) groups.set(base, [model])
    else list.push(model)
  }
  const drop = new Set()
  for (const list of groups.values()) {
    if (list.length < 2) continue
    const tiered = list.filter((model) => tierOf(model?.apiId) !== undefined)
    if (tiered.length === 0) continue
    // 保留档位最高的那条；同档位重复下发时取先出现的那条（平台按权重排过）。
    const best = tiered.reduce((a, b) => (TIER_ORDER[tierOf(b.apiId)] > TIER_ORDER[tierOf(a.apiId)] ? b : a))
    for (const model of list) if (model !== best) drop.add(model)
  }
  return drop.size === 0 ? models : models.filter((model) => !drop.has(model))
}

/** 档位的展示名（给「需 Pro 档」这类提示用）。 */
const TIER_LABELS = Object.freeze({ basic: "Basic", pro: "Pro", ultra: "Ultra" })

/** `tierOf` 的展示名；无前缀返回空串。 */
export function tierLabelOf(apiId) {
  const tier = tierOf(apiId)
  return tier === undefined ? "" : (TIER_LABELS[tier] ?? tier)
}

/**
 * 这个条目超出账号档位了吗（超出 = 选了必 403）。
 *
 * 任何一方档位未知都返回 false —— 不做无根据的标记，宁可漏标也不误标。
 */
export function tierBlocked(apiId, accountTier) {
  const need = TIER_ORDER[tierOf(apiId)]
  const have = TIER_ORDER[accountTier]
  if (need === undefined || have === undefined) return false
  return need > have
}

/**
 * 按账号档位过滤目录条目，并隐藏积分孪生。
 *
 * ⚠ **默认不再过滤**（0.2.51 起）。原因：用户明确要求「平台目录里有的全列出来」，
 * 而 2026-12-09 实测 basic 账号拿到 pro / ultra 条目时，网关回的是 403 —— 那是
 * 「这个号没买这档」，不是「这个模型不存在」。藏起来会让用户以为插件漏了模型。
 * 展示层负责在名字里标「需 Pro 档」，让人点之前就知道。
 *
 * 要恢复旧的收窄行为（basic 账号只看得到 basic）设 `MAGPIE_MONKEYCODE_TIER_FILTER=1`。
 *
 * @param {Array<{ apiId?: string }>} models
 * @param {string} [tier] `basic` | `pro` | `ultra`
 */
export function filterByTier(models, tier) {
  if (process.env.MAGPIE_MONKEYCODE_TIER_FILTER !== "1") return models
  const cap = TIER_ORDER[tier]
  if (cap === undefined) return models
  const kept = models.filter((model) => {
    const hit = tierOf(model?.apiId)
    return hit === undefined || TIER_ORDER[hit] <= cap
  })
  return hideCreditTwins(kept.length > 0 ? kept : models)
}

/**
 * 拉一次目录 + 倍率，得到「这次平台给了什么」的快照（还没探测）。
 *
 * 拆出来是因为探测是另一件事：`probeCatalog` 每条发一个真请求、每批并发 4，
 * 最坏一轮 `ceil(N/4) × timeoutMs`，不能和「拉目录」混在同一条返回路径上。
 */
async function catalogSnapshot(cookie, site, { fetchImpl = fetch, timeoutMs = 20_000, tier } = {}) {
  const result = await fetchCatalog(cookie, site, { fetchImpl, timeoutMs })
  if (!result.ok) return { ok: false, error: result.error }
  const narrowed = filterByTier(result.models, tier)
  // 倍率：平台「每百万 token 积分单价」→ magpie 的 rate（徽章显示成 0.1×）。
  // 探测只加 verdict、不碰 price，所以在这里合一次就够。
  const prices = await fetchPrices(cookie, site, { fetchImpl, timeoutMs }).catch(() => new Map())
  const models = narrowed.map((model) => {
    const price = prices.get(model.apiId)
    return price === undefined ? model : { ...model, price }
  })
  return { ok: true, models }
}

/**
 * 探测一轮并把带 verdict 的目录重写进缓存。
 *
 * ⚠ **调用方不许 await 它**。0.2.54 把它串在登录成功的返回路径上：44 条目录、
 * 并发 4、单次 300ms 实测 +3.4 秒，而单条 `timeoutMs` 是 20 秒 ⇒ 最坏
 * `11 批 × 20s = 220s`，紧贴 `BROWSER_LOGIN_TIMEOUT_MS`（240s）。一个几秒就能
 * 返回的登录会被探测拖到接近超时上限，而且这 44 次真请求正好打在用户最想看到
 * 模型列表的那一刻。
 *
 * `stamp` 是落盘那一刻的时间戳：期间缓存若被另一次刷新（换档位 / 换账号）重写，
 * 这一轮的探测结果就作废，不许拿旧的盖新的。
 */
function probeInBackground(credential, site, models, { fetchImpl = fetch, timeoutMs = 20_000, tier, stamp } = {}) {
  return probeCatalog(credential, site, models, { fetchImpl, timeoutMs })
    .then((probed) => {
      if (readCatalog(site.id)?.fetchedAt !== stamp) return false
      return writeCatalog(site.id, probed, { tier, fetchedAt: stamp })
    })
    .catch(() => {})
}

/**
 * 拉一次并落盘（后台用）。永不抛错 —— 目录刷新失败不该打断任何用户操作。
 *
 * 先落「未探测」的目录，探测在后台补：一次刷新要么让列表更新，要么什么都不改，
 * 不会因为探测慢而拖着调用方（登录窗口 / 额度卡片）。
 *
 * 探测默认开（`MAGPIE_MONKEYCODE_PROBE=0` 关）：平台目录会列「没上架」的模型 ——
 * 2026-12-09 实测国内站 44 条里 10 条网关直接回 `模型不存在或无权访问`。
 * 只有 `absent` 会被剔出列表，见 `probeVerdict` 的三分判据。
 */
export async function refreshCatalog(cookie, site, options = {}) {
  const tier = options.tier ?? readCatalog(site.id)?.tier
  const snapshot = await catalogSnapshot(cookie, site, { ...options, tier })
  if (!snapshot.ok) return false
  const stamp = Date.now()
  if (!writeCatalog(site.id, snapshot.models, { tier, fetchedAt: stamp })) return false
  const probing = options.probe ?? process.env.MAGPIE_MONKEYCODE_PROBE !== "0"
  if (probing && options.credential !== undefined) {
    probeInBackground(options.credential, site, snapshot.models, {
      fetchImpl: options.fetchImpl,
      timeoutMs: options.timeoutMs,
      tier,
      stamp,
    })
  }
  return true
}

/**
 * 登录成功的那一刻就把目录落盘（调用方 `await` 的只是「拉目录 + 写缓存」这一小段）。
 *
 * 为什么必须在这一刻：magpie 紧接着会调 `provider.models`，而那里**只读缓存**
 * （在钩子里发网络请求就会变成「已登录但 magpie 无法列出它」，见本文件顶部）。
 * 缓存没有内容时，`configModels` 只能退回内置快照 —— 用户看到的是一张跟自己
 * 账号无关的通用表（2026-11-04 用户反馈的「basic / pro / ultra / 积分怎么这么多」）。
 *
 * 探测**不在这里等**：这一小段只有 1~2 个平台请求（几百毫秒），探测 N 个网关请求
 * 放到后台，写完再重写缓存。用户第一次打开会话看到的是真目录（可能含少量
 * 未探测条目），几秒后 verdict 补齐。
 *
 * `tier` 传账号的订阅档位（由 `resolveTier()` 推出来）：给了就按档位收窄，
 * 拿不到就按平台清单原样落盘。
 *
 * 失败**不阻塞登录**：拉不到就退回内置快照，但要说得出原因。
 *
 * @returns {Promise<{ ok: boolean, count?: number, error?: string }>}
 */
export async function warmCatalog(cookie, site, { fetchImpl = fetch, timeoutMs = 20_000, tier, credential, probe } = {}) {
  const snapshot = await catalogSnapshot(cookie, site, { fetchImpl, timeoutMs, tier })
  if (!snapshot.ok) return { ok: false, error: snapshot.error }
  const stamp = Date.now()
  if (!writeCatalog(site.id, snapshot.models, { tier, fetchedAt: stamp })) {
    return { ok: false, error: "目录缓存写不进去" }
  }
  const probing = probe ?? process.env.MAGPIE_MONKEYCODE_PROBE !== "0"
  if (probing && credential !== undefined) {
    probeInBackground(credential, site, snapshot.models, { fetchImpl, timeoutMs, tier, stamp })
  }
  return { ok: true, count: snapshot.models.length }
}
