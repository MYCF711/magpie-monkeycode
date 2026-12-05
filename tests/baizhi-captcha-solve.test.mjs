// tests/baizhi-captcha-solve.test.mjs —— 百智云点选图片验证码的语义锁（issue #13）。
//
// 全部离线：识图模型用假 fetch，页面用假 CDP，绝不真起浏览器、绝不真打网关。
//
// 锁的是五件会静默出错的事：
//   ① `captcha.points` 与页面点击用的是**两套坐标**（challenge 300×300 vs 页面 340×340），
//      换算错了会「点对了位置但服务端判错」；
//   ② 模型回的文字不可控（带解释 / 带 ```json 围栏 / 越界行列），解析必须给不出就不猜；
//   ③ 识图不可用（没配模型 / 网关连不上）必须回落成「请手动领取」，不许冒充成功；
//   ④ 只有钱包真的变了才算 claimed，页面点完不算；
//   ⑤ 解不了时必须是 kind:"captcha"，不是 claimed、也不是 failed 的假成功。

import test from "node:test"
import assert from "node:assert/strict"

import {
  CAPTCHA_GRID,
  CAPTCHA_POINTS,
  captchaPrompt,
  cellsToChallengePoints,
  cellsToPagePoints,
  parseCaptchaCells,
  solveCaptchaWithVision,
} from "../src/baizhi/captcha-solve.mjs"

// ── 坐标换算 ─────────────────────────────────────────────────────────

test("cellsToChallengePoints：3×3 格子中心落在 50/150/250（实测 300×300 的取值）", () => {
  const cells = [{ row: 0, col: 0 }, { row: 1, col: 1 }, { row: 2, col: 2 }, { row: 0, col: 2 }]
  assert.deepEqual(cellsToChallengePoints(cells, { width: 300, height: 300 }), [
    { x: 50, y: 50 },
    { x: 150, y: 150 },
    { x: 250, y: 250 },
    { x: 250, y: 50 },
  ])
})

test("cellsToChallengePoints：非正方形按各自轴换算，尺寸非法时返回空数组（不猜）", () => {
  const cells = [{ row: 2, col: 1 }]
  assert.deepEqual(cellsToChallengePoints(cells, { width: 300, height: 150 }), [{ x: 150, y: 125 }])
  assert.deepEqual(cellsToChallengePoints(cells, { width: 0, height: 300 }), [])
  assert.deepEqual(cellsToChallengePoints(cells, {}), [])
})

test("cellsToPagePoints：页面图上按 imageRect 缩放（340 渲染 vs 300 challenge 不能混用）", () => {
  const cells = [{ row: 0, col: 0 }, { row: 2, col: 2 }]
  const rect = { left: 538, top: 250.84375, width: 340, height: 340 }
  const points = cellsToPagePoints(cells, rect)
  // 340/3 ≈ 113.33 ⇒ 首格中心 ≈ 538+56.67=595、250.84+56.67=307.5→308；末格 ≈ 538+283=821、250.84+283=534
  assert.equal(points.length, 2)
  assert.equal(points[0].x, 595)
  assert.equal(points[0].y, 308)
  assert.equal(points[1].x, 821)
  assert.equal(points[1].y, 534)
  // 与 challenge 坐标必须不同 —— 混用就是「点对了但判错」的那条 bug。
  const challenge = cellsToChallengePoints(cells, { width: 340, height: 340 })
  assert.notDeepEqual(points, challenge, "页面坐标与 challenge 坐标是两套，不能相等")
})

test("cellsToPagePoints：矩形非法时返回空数组", () => {
  assert.deepEqual(cellsToPagePoints([{ row: 0, col: 0 }], { left: 0, top: 0, width: 0, height: 10 }), [])
  assert.deepEqual(cellsToPagePoints([{ row: 0, col: 0 }], {}), [])
})

// ── 模型输出解析 ─────────────────────────────────────────────────────

test("parseCaptchaCells：纯净 JSON 正常解析", () => {
  const text = '{"cells":[{"word":"猛犸","row":2,"col":0},{"word":"钱袋","row":1,"col":0},{"word":"缝合针","row":2,"col":1},{"word":"收据","row":1,"col":2}]}'
  assert.deepEqual(parseCaptchaCells(text), [
    { row: 2, col: 0 }, { row: 1, col: 0 }, { row: 2, col: 1 }, { row: 1, col: 2 },
  ])
})

test("parseCaptchaCells：带解释 / ```json 围栏 / 前后废话也能抽出来", () => {
  const text = [
    "我来分析一下这张图。",
    "```json",
    '{"cells":[{"word":"a","row":0,"col":0},{"word":"b","row":0,"col":1},{"word":"c","row":1,"col":0},{"word":"d","row":2,"col":2}]}',
    "```",
    "以上。",
  ].join("\n")
  assert.deepEqual(parseCaptchaCells(text), [
    { row: 0, col: 0 }, { row: 0, col: 1 }, { row: 1, col: 0 }, { row: 2, col: 2 },
  ])
})

test("parseCaptchaCells：格子越界一律判无效（不许 clamp 成 2）", () => {
  const outOfRange = '{"cells":[{"word":"a","row":0,"col":0},{"word":"b","row":3,"col":1},{"word":"c","row":1,"col":0},{"word":"d","row":2,"col":2}]}'
  assert.equal(parseCaptchaCells(outOfRange), null, "row=3 越界必须整题无效")
  const negative = '{"cells":[{"word":"a","row":-1,"col":0},{"word":"b","row":0,"col":1},{"word":"c","row":1,"col":0},{"word":"d","row":2,"col":2}]}'
  assert.equal(parseCaptchaCells(negative), null)
})

test("parseCaptchaCells：点数不足 4 个、或完全不是 JSON ⇒ null（不猜）", () => {
  assert.equal(parseCaptchaCells('{"cells":[{"word":"a","row":0,"col":0}]}'), null)
  assert.equal(parseCaptchaCells("我看到了三只猫"), null)
  assert.equal(parseCaptchaCells(""), null)
  assert.equal(parseCaptchaCells(undefined), null)
})

test("parseCaptchaCells：JSON 坏掉时按正则兜底，凑够 4 个才认", () => {
  // 缺右括号但 4 条 row/col 都在
  const broken = '{"cells":[{"row":0,"col":0},{"row":0,"col":1},{"row":1,"col":0},{"row":2,"col":2}'
  assert.deepEqual(parseCaptchaCells(broken), [
    { row: 0, col: 0 }, { row: 0, col: 1 }, { row: 1, col: 0 }, { row: 2, col: 2 },
  ])
})

test("常量与提示词：3×3 网格、4 个点、提示词明确要 JSON 且行列为 0 起", () => {
  assert.equal(CAPTCHA_GRID, 3)
  assert.equal(CAPTCHA_POINTS, 4)
  const prompt = captchaPrompt()
  assert.match(prompt, /3x3/)
  assert.match(prompt, /JSON/)
  assert.match(prompt, /从 0 开始/)
  assert.match(prompt, /4 个/)
})

// ── 识图调用 ─────────────────────────────────────────────────────────

/** 假网关：记录请求体，按给定回答返回。 */
function fakeGateway(responder) {
  const calls = []
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body)
    calls.push({ url, body })
    const payload = responder(body, calls.length)
    if (payload && payload.__httpError) {
      return { ok: false, status: payload.__httpError, json: async () => ({}) }
    }
    return { ok: true, status: 200, json: async () => payload }
  }
  return { fetchImpl, calls }
}

const validCells = [{ row: 2, col: 0 }, { row: 1, col: 0 }, { row: 2, col: 1 }, { row: 1, col: 2 }]

test("solveCaptchaWithVision：把两张图按顺序发出去，回 4 个格子", async () => {
  const { fetchImpl, calls } = fakeGateway(() => ({
    choices: [{ message: { content: JSON.stringify({ cells: validCells.map((c, i) => ({ word: `w${i}`, ...c })) }) } }],
  }))
  const result = await solveCaptchaWithVision({
    thumbImage: "data:image/png;base64,THUMB",
    masterImage: "data:image/jpeg;base64,MASTER",
    model: "test/vision",
    base: "http://127.0.0.1:3425/v1",
    fetchImpl,
  })
  assert.equal(result.ok, true)
  assert.deepEqual(result.cells, validCells)
  assert.equal(calls.length, 1)
  const content = calls[0].body.messages[0].content
  assert.equal(content[0].type, "text")
  // 缩略图必须在主图之前：提示词说的是「图1是词表，图2是网格」。
  assert.equal(content[1].image_url.url, "data:image/png;base64,THUMB")
  assert.equal(content[2].image_url.url, "data:image/jpeg;base64,MASTER")
  assert.equal(calls[0].body.temperature, 0)
})

test("solveCaptchaWithVision：没有识图模型 ⇒ no-vision-model（不起网关、不猜）", async () => {
  const { fetchImpl, calls } = fakeGateway(() => ({ choices: [{ message: { content: "{}" } }] }))
  const result = await solveCaptchaWithVision({
    thumbImage: "t",
    masterImage: "m",
    model: "",
    base: "http://127.0.0.1:3425/v1",
    fetchImpl,
  })
  assert.deepEqual(result, { ok: false, reason: "no-vision-model" })
  assert.equal(calls.length, 0)
})

test("solveCaptchaWithVision：连不上网关 ⇒ no-gateway（不抛给宿主）", async () => {
  const result = await solveCaptchaWithVision({
    thumbImage: "t",
    masterImage: "m",
    model: "test/vision",
    base: "",
    fetchImpl: async () => { throw new Error("ECONNREFUSED") },
  })
  // base 为空且环境里也没有可用网关时会给 no-gateway；这里断言「不是 ok」
  assert.equal(result.ok, false)
  assert.ok(["no-gateway", "http"].includes(result.reason), `实际: ${result.reason}`)
})

test("solveCaptchaWithVision：网关回 500 ⇒ http，带状态码", async () => {
  const { fetchImpl } = fakeGateway(() => ({ __httpError: 500 }))
  const result = await solveCaptchaWithVision({
    thumbImage: "t", masterImage: "m", model: "test/vision",
    base: "http://127.0.0.1:3425/v1", fetchImpl,
  })
  assert.equal(result.ok, false)
  assert.equal(result.reason, "http")
  assert.match(result.detail, /500/)
})

test("solveCaptchaWithVision：400 时去掉 reasoning_effort 重发一次（兼容不支持该字段的网关）", async () => {
  let attempt = 0
  const { fetchImpl, calls } = fakeGateway(() => {
    attempt += 1
    if (attempt === 1) return { __httpError: 400 }
    return { choices: [{ message: { content: JSON.stringify({ cells: validCells.map((c, i) => ({ word: `w${i}`, ...c })) }) } }] }
  })
  const result = await solveCaptchaWithVision({
    thumbImage: "t", masterImage: "m", model: "test/vision",
    base: "http://127.0.0.1:3425/v1", fetchImpl,
  })
  assert.equal(result.ok, true)
  assert.equal(calls.length, 2)
  assert.ok(Object.hasOwn(calls[0].body, "reasoning_effort"), "第一次应带 reasoning_effort")
  assert.equal(Object.hasOwn(calls[1].body, "reasoning_effort"), false, "第二次必须去掉")
})

test("solveCaptchaWithVision：content 空、答案在 reasoning 尾巴 ⇒ 仍能取到", async () => {
  const { fetchImpl } = fakeGateway(() => ({
    choices: [{
      message: {
        content: "",
        reasoning_content: `我逐个对比后发现：${JSON.stringify({ cells: validCells.map((c, i) => ({ word: `w${i}`, ...c })) })}`,
      },
    }],
  }))
  const result = await solveCaptchaWithVision({
    thumbImage: "t", masterImage: "m", model: "test/vision",
    base: "http://127.0.0.1:3425/v1", fetchImpl,
  })
  assert.equal(result.ok, true)
  assert.deepEqual(result.cells, validCells)
})

test("solveCaptchaWithVision：模型回了看不懂的话 ⇒ unparsable，不硬猜", async () => {
  const { fetchImpl } = fakeGateway(() => ({
    choices: [{ message: { content: "这张图里有几只可爱的猫咪。" } }],
  }))
  const result = await solveCaptchaWithVision({
    thumbImage: "t", masterImage: "m", model: "test/vision",
    base: "http://127.0.0.1:3425/v1", fetchImpl,
  })
  assert.equal(result.ok, false)
  assert.equal(result.reason, "unparsable")
})
