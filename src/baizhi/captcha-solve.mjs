// 百智云每日积分「点选图片验证码」：把图交给识图模型，换回 4 个网格点（issue #13）。
//
// ## 为什么必须是「识图模型」而不是内置识别
//
// 2026-11-19 取证到验证码的真实形态（captcha 报文）：
//
// ```
// thumb_image   200x60  一行文字：4 个中文名词，从左到右
// master_image  300x300 3x3 的 emoji 网格，上面画了波浪线干扰
// ```
//
// 要求「按下图的顺序点四个图形」—— 先读缩略图里的 4 个词，再到网格里分别找到
// 对应 emoji 的格子。这**不是**纯 OCR：两张图要对上语义，只能靠视觉模型。
// 插件里本来就有「识图判角度」的先例（`src/vision-clock.mjs`，用户自己选的 magpie 识图模型），
// 这里复用同一套网关与模型设置，不额外要求配 key。
//
// ## 坐标空间（最容易踩错的一处）
//
// `captcha.points` 用的是 **challenge 自己的坐标系**（`captcha.width × captcha.height`，
// 实测 300×300），不是页面坐标；页面上的图是等比缩放的（实测 340×340）。
// 所以：
//   ① 视觉模型只回**格子行列**（row/col，0–2），换算成 challenge 坐标由本模块做；
//   ② 真实鼠标点击要落在缩放后的 `image_rect` 内，`Input.dispatchMouseEvent` 用页面坐标。
// 两者各自换算，不要混用 —— 混了就是「点对了但服务端判错」。
//
// ## 已知边界（写清，别假装没关系）
//
// - 视觉判错就是判错：上游会再下发一张新验证码（`captcha_required: true`），
//   所以这里做成**有限轮重试**（默认 2 轮），每轮都换新图，且每轮都重新读图。
// - 识图模型是用户自己在 magpie 设置里选的；没配 / 连不上网关时返回 `unavailable`，
//   由上层回落成「请到控制台手动领取」—— 绝不冒充成功。

import { readVisionModel, resolveGatewayBase } from "../vision-clock.mjs"

/** 网格边长：`master_image` 是 3×3（2026-11-19 / 2026-12-06 两次实测都是 3×3）。 */
export const CAPTCHA_GRID = 3

/** 一题要几个点（缩略图里 4 个词，页面文案「请按下图顺序点击四个图形」）。 */
export const CAPTCHA_POINTS = 4

/** 默认最多换几张图（每次判错上游都会下发新图）。 */
export const CAPTCHA_MAX_ROUNDS = 2

/** 识图模型的提示词。要「只输出 JSON」，否则解析会被解释性文字带偏。 */
export function captchaPrompt() {
  return [
    "图1是 4 个中文目标词（从左到右依次排列）。",
    "图2是一个 3x3 的 emoji 网格，每格一个 emoji，上面有波浪线干扰。",
    "任务：按图1的词序，找出每个词对应的 emoji 在图2里的格子位置。",
    '只输出一行 JSON，不要解释、不要 Markdown 代码块：{"cells":[{"word":"词","row":0,"col":0},...]}',
    "row 与 col 都从 0 开始计数，共 3 行 3 列。必须给出 4 个格子，顺序与图1一致。",
  ].join("\n")
}

/**
 * 从模型回答里抽出 cells 数组。
 *
 * 模型回的形状不可控（可能带解释、可能包 ```json 围栏），所以：
 * 先找第一个 `{` 到最后一个 `}` 的片段，解析失败再退一步按正则逐条抓 `row`/`col`。
 *
 * @param {string} text
 * @returns {{row:number, col:number}[] | null} 合法时返回 CAPTCHA_POINTS 个格子，否则 null
 */
export function parseCaptchaCells(text) {
  const raw = String(text ?? "")
  const start = raw.indexOf("{")
  const end = raw.lastIndexOf("}")
  if (start >= 0 && end > start) {
    try {
      const parsed = JSON.parse(raw.slice(start, end + 1))
      const cells = Array.isArray(parsed?.cells) ? parsed.cells : undefined
      if (cells !== undefined) {
        const out = []
        for (const cell of cells) {
          const row = Number(cell?.row)
          const col = Number(cell?.col)
          // 越界的格子直接判这道题无效（不 clamp —— clamp 会把「3」悄悄变成「2」，
          // 看起来点对了其实点错了格子）。
          if (!Number.isInteger(row) || !Number.isInteger(col)) return null
          if (row < 0 || row >= CAPTCHA_GRID || col < 0 || col >= CAPTCHA_GRID) return null
          out.push({ row, col })
        }
        return out.length === CAPTCHA_POINTS ? out : null
      }
    } catch {
      /* 落到正则兜底 */
    }
  }
  const out = []
  for (const match of raw.matchAll(/"row"\s*:\s*(\d+)\s*,\s*"col"\s*:\s*(\d+)/g)) {
    const row = Number(match[1])
    const col = Number(match[2])
    if (row < CAPTCHA_GRID && col < CAPTCHA_GRID) out.push({ row, col })
  }
  return out.length === CAPTCHA_POINTS ? out : null
}

/**
 * 网格格子 → challenge 坐标系里的点（格子中心）。
 *
 * `captcha.points` 用的就是这套坐标（实测 300×300 的图，点落在 50/150/250 上）。
 *
 * @param {{row:number,col:number}[]} cells
 * @param {{width:number, height:number}} challenge
 * @returns {{x:number,y:number}[]}
 */
export function cellsToChallengePoints(cells, challenge) {
  const width = Number(challenge?.width)
  const height = Number(challenge?.height)
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return []
  const cellWidth = width / CAPTCHA_GRID
  const cellHeight = height / CAPTCHA_GRID
  return cells.map((cell) => ({
    x: Math.round(cellWidth * cell.col + cellWidth / 2),
    y: Math.round(cellHeight * cell.row + cellHeight / 2),
  }))
}

/**
 * 同一个格子 → **页面坐标**里的点（用于真实鼠标点击）。
 *
 * 页面上的图是按 CSS 尺寸渲染的，通常与 challenge 尺寸不同（实测 340 vs 300），
 * 所以必须按 `imageRect` 缩放，不能直接拿 challenge 坐标点。
 *
 * @param {{row:number,col:number}[]} cells
 * @param {{left:number, top:number, width:number, height:number}} imageRect
 * @returns {{x:number,y:number}[]}
 */
export function cellsToPagePoints(cells, imageRect) {
  const left = Number(imageRect?.left)
  const top = Number(imageRect?.top)
  const width = Number(imageRect?.width)
  const height = Number(imageRect?.height)
  if (![left, top, width, height].every(Number.isFinite) || width <= 0 || height <= 0) return []
  const cellWidth = width / CAPTCHA_GRID
  const cellHeight = height / CAPTCHA_GRID
  return cells.map((cell) => ({
    x: Math.round(left + cellWidth * cell.col + cellWidth / 2),
    y: Math.round(top + cellHeight * cell.row + cellHeight / 2),
  }))
}

/**
 * 读一次图，让识图模型给出 4 个格子。
 *
 * @param {{thumbImage:string, masterImage:string, model?:string, base?:string, fetchImpl?:Function, timeoutMs?:number}} o
 * @returns {Promise<{ok:true, cells:{row:number,col:number}[], model:string}
 *                  |{ok:false, reason:"no-vision-model"|"no-gateway"|"http"|"unparsable", detail?:string}>}
 */
export async function solveCaptchaWithVision({
  thumbImage,
  masterImage,
  model: overrideModel,
  base: overrideBase,
  fetchImpl = fetch,
  timeoutMs = 90_000,
} = {}) {
  // 显式传 `model: ""` 表示「按没有识图模型处理」（测试与调用方都能锁住这条分支）；
  // 只有完全没传（undefined）才去读用户设置。
  const model = overrideModel !== undefined ? overrideModel : readVisionModel()
  if (!model) return { ok: false, reason: "no-vision-model" }
  const base = overrideBase || await resolveGatewayBase()
  if (!base) return { ok: false, reason: "no-gateway", detail: "连不上 magpie 自己的网关（试过 3425/3426/8080）" }

  const body = {
    model,
    max_tokens: 4000,
    temperature: 0,
    // 与 vision-clock 同样的省法：实测更快更稳；被 400 就删掉重发（下面那层兜底）。
    reasoning_effort: "low",
    messages: [{
      role: "user",
      content: [
        { type: "text", text: captchaPrompt() },
        { type: "image_url", image_url: { url: thumbImage } },
        { type: "image_url", image_url: { url: masterImage } },
      ],
    }],
  }
  const send = (payload) => fetchImpl(`${base}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs),
  })

  let response
  try {
    response = await send(body)
    if (response.status === 400 && Object.hasOwn(body, "reasoning_effort")) {
      delete body.reasoning_effort
      response = await send(body)
    }
  } catch (error) {
    return { ok: false, reason: "http", detail: error instanceof Error ? error.message : String(error) }
  }
  if (!response.ok) return { ok: false, reason: "http", detail: `识图模型回 HTTP ${response.status}` }

  let payload
  try {
    payload = await response.json()
  } catch (error) {
    return { ok: false, reason: "unparsable", detail: error instanceof Error ? error.message : String(error) }
  }
  const message = payload?.choices?.[0]?.message ?? {}
  // ① 正常：答案在 content。② 兜底：推理模型被截断、content 为空，答案在 reasoning 尾巴上。
  const content = String(message.content ?? "").trim()
  const reasoning = String(message.reasoning_content ?? "")
  const cells = parseCaptchaCells(content) ?? (reasoning ? parseCaptchaCells(reasoning.slice(-400)) : null)
  if (cells === null) {
    return { ok: false, reason: "unparsable", detail: (content || reasoning).slice(-200) }
  }
  return { ok: true, cells, model }
}
