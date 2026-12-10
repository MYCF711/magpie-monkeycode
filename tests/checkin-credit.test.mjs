// tests/checkin-credit.test.mjs —— 「已签到」也要说清今天到账多少
//
// 2026-12-09 实测：两站签到都给 100 积分/天，但签到接口只回 `{checked_in:true}` 不给金额。
// 插件第二次调用走 already-claimed 分支，以前那句「今天已经签到过了」把金额吞了，
// 用户看到的是「国际站 +100、国内站什么都没有」，误以为国内站不给。
import test from "node:test"
import assert from "node:assert/strict"

import { fetchTodayCheckinCredit } from "../src/monkeycode/credits.mjs"

const site = {
  id: "monkeycode",
  platformBaseUrl: "https://monkeycode-ai.com",
  gatewayBaseUrl: "https://proxy.monkeycode-ai.com/v1",
  sessionCookie: "monkeycode_ai_session",
}

const NOW = new Date("2026-12-09T12:00:00+08:00")
const TODAY = Math.floor(new Date("2026-12-09T10:51:00+08:00").getTime() / 1000)
const YESTERDAY = Math.floor(new Date("2026-12-08T09:00:00+08:00").getTime() / 1000)

/** 假流水接口：按 page 返回给定页；参数大小一律忽略（真实接口每页只给 10 条）。 */
function fakeTransactions(pages) {
  const urls = []
  const fetchImpl = async (url) => {
    urls.push(String(url))
    const match = /[?&]page=(\d+)/.exec(String(url))
    const page = match === null ? 1 : Number(match[1])
    const transactions = pages[page - 1] ?? []
    return Response.json({
      code: 0,
      message: "success",
      data: { transactions, page: { has_next_page: page < pages.length } },
    })
  }
  return { fetchImpl, urls }
}

const consume = (at) => ({ kind: "model_consumption", amount: 7, created_at: at })
const checkin = (at, amount = 100_000) => ({ kind: "checkin", amount, created_at: at, remark: "每日签到奖励 100 积分" })

test("fetchTodayCheckinCredit：第一页就有今天的签到 → 返回 100 积分", async () => {
  const { fetchImpl } = fakeTransactions([[consume(TODAY + 60), checkin(TODAY), consume(TODAY - 120)]])
  const credit = await fetchTodayCheckinCredit("c=1", site, { fetchImpl, now: NOW })
  assert.equal(credit, 100, "amount=100000（千分之一）要换算成 100 积分")
})

test("fetchTodayCheckinCredit：签到在后面的页也要翻到", async () => {
  const page1 = Array.from({ length: 10 }, (_, i) => consume(TODAY + 600 - i * 10))
  const page2 = [checkin(TODAY), consume(TODAY - 300)]
  const { fetchImpl, urls } = fakeTransactions([page1, page2])
  const credit = await fetchTodayCheckinCredit("c=1", site, { fetchImpl, now: NOW })
  assert.equal(credit, 100)
  assert.equal(urls.length, 2, "必须翻到第二页")
})

test("fetchTodayCheckinCredit：今天没签到 → undefined（不编一个数字）", async () => {
  const { fetchImpl } = fakeTransactions([[consume(TODAY + 60), consume(YESTERDAY), checkin(YESTERDAY)]])
  const credit = await fetchTodayCheckinCredit("c=1", site, { fetchImpl, now: NOW })
  assert.equal(credit, undefined, "昨天的签到不算今天的")
})

test("fetchTodayCheckinCredit：翻到早于今天就不再翻（不给上游打无上限的请求）", async () => {
  const page1 = [consume(TODAY + 60)]
  const page2 = [consume(YESTERDAY)]
  const { fetchImpl, urls } = fakeTransactions([page1, page2, [checkin(YESTERDAY)]])
  const credit = await fetchTodayCheckinCredit("c=1", site, { fetchImpl, now: NOW })
  assert.equal(credit, undefined)
  assert.equal(urls.length, 2, "第二页最老记录已早于今天 ⇒ 停")
})

test("fetchTodayCheckinCredit：没有网页会话 → undefined，不发请求", async () => {
  let called = false
  const credit = await fetchTodayCheckinCredit(undefined, site, {
    fetchImpl: async () => { called = true; return Response.json({}) },
    now: NOW,
  })
  assert.equal(credit, undefined)
  assert.equal(called, false)
})

test("fetchTodayCheckinCredit：接口挂掉 → undefined，不抛", async () => {
  const credit = await fetchTodayCheckinCredit("c=1", site, {
    fetchImpl: async () => new Response("boom", { status: 500 }),
    now: NOW,
  })
  assert.equal(credit, undefined)
})
