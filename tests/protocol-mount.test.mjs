// tests/protocol-mount.test.mjs —— 一个 provider 挂三种协议时的装配契约
//
// 2026-12-09 实测（国际站 basic 账号）：MonkeyCode 网关的
//   /v1/messages、/v1/responses、/v1/chat/completions 全部 200。
// 所以目录里 interface_type=openai_responses 的条目必须能进 magpie，且：
//   ① 每条模型带自己的 `api.npm`（宿主按它选 SDK 并拼请求路径）；
//   ② 请求体里缺 system 时，补的**字段名要跟端点走**（否则签名用的 prompt 为空 ⇒ 403）。
import test from "node:test"
import assert from "node:assert/strict"

import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

process.env.MAGPIE_MONKEYCODE_CACHE_DIR = join(tmpdir(), "__magpie_protocol_mount__")
delete process.env.MAGPIE_MONKEYCODE_TIER_FILTER

const entry = await import("../index.mjs")

const AUTH = {
  type: "api",
  key: JSON.stringify({ access_token: "oma_test", signing_secret: "s".repeat(48) }),
}

/** 在隔离缓存目录里写一份目录，跑完恢复 env。 */
async function withCatalog(siteId, models, fn) {
  const dir = mkdtempSync(join(tmpdir(), `magpie-proto-${siteId}-`))
  const previous = process.env.MAGPIE_MONKEYCODE_CACHE_DIR
  try {
    process.env.MAGPIE_MONKEYCODE_CACHE_DIR = dir
    writeFileSync(join(dir, `monkeycode-models-${siteId}.json`), `${JSON.stringify({ fetchedAt: Date.now(), tier: "basic", models }, null, 2)}\n`)
    await fn()
  } finally {
    if (previous === undefined) delete process.env.MAGPIE_MONKEYCODE_CACHE_DIR
    else process.env.MAGPIE_MONKEYCODE_CACHE_DIR = previous
    rmSync(dir, { recursive: true, force: true })
  }
}

const CATALOG = [
  {
    id: "monkeycode-basic-deepseek-flash",
    apiId: "monkeycode-basic/deepseek-flash",
    name: "monkeycode-basic/deepseek-flash",
    protocol: "anthropic",
    context: 1048576,
    output: 32000,
    image: true,
    free: false,
    hidden: false,
    price: 200,
  },
  {
    id: "monkeycode-basic-qwen3-8-flash",
    apiId: "monkeycode-basic/qwen3.8-flash",
    name: "monkeycode-basic/qwen3.8-flash",
    protocol: "openai_responses",
    context: 200000,
    output: 32000,
    image: true,
    free: true,
    hidden: false,
  },
  {
    id: "monkeycode-pro-grok-4-6",
    apiId: "monkeycode-pro/grok-4.6",
    name: "monkeycode-pro/grok-4.6",
    protocol: "openai_responses",
    context: 200000,
    output: 32000,
    image: true,
    free: false,
    hidden: false,
  },
  {
    // 平台标了 hidden，但实测能调 —— 必须列出来，名字标「未上架」。
    id: "monkeycode-basic-deepseek-v4-flash",
    apiId: "monkeycode-basic/deepseek-v4-flash",
    name: "monkeycode-basic/deepseek-v4-flash",
    protocol: "anthropic",
    context: 1048576,
    output: 32000,
    image: false,
    free: false,
    hidden: true,
    price: 800,
  },
]

test("configModels：倍率 = input_price / 200，价格缺失就不写 rate", async () => {
  const plugin = await entry.MonkeyCodeIntlAuthPlugin({ client: {} })
  await withCatalog("monkeycodeintl", CATALOG, async () => {
    const config = { provider: {} }
    await plugin.config(config)
    const models = config.provider.monkeycodeintl.models
    assert.equal(models["monkeycode-basic-deepseek-flash"].rate, 1, "200 是基准档 → 1.0×")
    assert.equal(models["monkeycode-basic-deepseek-v4-flash"].rate, 4, "800 → 4.0×")
    // 没有价格的条目（grok 在 CATALOG 里没写 price）不许编一个 rate 出来。
    assert.equal(models["monkeycode-basic-qwen3-8-flash"].rate, undefined)
  })
})

test("configModels：每条模型带自己的 api.npm，协议不同 SDK 不同", async () => {
  const plugin = await entry.MonkeyCodeIntlAuthPlugin({ client: {} })
  await withCatalog("monkeycodeintl", CATALOG, async () => {
    const config = { provider: {} }
    await plugin.config(config)
    const models = config.provider.monkeycodeintl.models

    assert.equal(models["monkeycode-basic-deepseek-flash"].api.npm, "@ai-sdk/anthropic")
    assert.equal(models["monkeycode-basic-qwen3-8-flash"].api.npm, "@ai-sdk/openai", "Responses 走 @ai-sdk/openai")
    // 请求体里的 model 必须是平台原值
    assert.equal(models["monkeycode-basic-qwen3-8-flash"].api.id, "monkeycode-basic/qwen3.8-flash")
    // 默认只列这个号真能调的：pro 那条被挡在列表外（点了必 403）。
    assert.equal(Object.keys(models).length, 3)
    assert.equal(models["monkeycode-pro-grok-4-6"], undefined, "档位不够的默认不进列表")
  })
})

test("configModels：MAGPIE_MONKEYCODE_SHOW_ALL_TIERS=1 才列出档位不够的条目并标注", async () => {
  const plugin = await entry.MonkeyCodeIntlAuthPlugin({ client: {} })
  const before = process.env.MAGPIE_MONKEYCODE_SHOW_ALL_TIERS
  process.env.MAGPIE_MONKEYCODE_SHOW_ALL_TIERS = "1"
  try {
    await withCatalog("monkeycodeintl", CATALOG, async () => {
      const config = { provider: {} }
      await plugin.config(config)
      const models = config.provider.monkeycodeintl.models
      assert.equal(Object.keys(models).length, 4)
      assert.equal(models["monkeycode-pro-grok-4-6"].name, "Grok-4.6（需 Pro 档）")
    })
  } finally {
    if (before === undefined) delete process.env.MAGPIE_MONKEYCODE_SHOW_ALL_TIERS
    else process.env.MAGPIE_MONKEYCODE_SHOW_ALL_TIERS = before
  }
})

test("configModels：窗口按协议走 —— anthropic 抬到 1M，Responses 照平台值", async () => {
  const plugin = await entry.MonkeyCodeIntlAuthPlugin({ client: {} })
  await withCatalog("monkeycodeintl", CATALOG, async () => {
    const config = { provider: {} }
    await plugin.config(config)
    const models = config.provider.monkeycodeintl.models
    assert.equal(models["monkeycode-basic-deepseek-flash"].limit.context, 1048576)
    assert.equal(models["monkeycode-basic-qwen3-8-flash"].limit.context, 200000, "Responses 没有 1M 证据，不许虚报")
  })
})

test("configModels：默认模式里没有「需 X 档」后缀——列表里每一条都真能用", async () => {
  const plugin = await entry.MonkeyCodeIntlAuthPlugin({ client: {} })
  await withCatalog("monkeycodeintl", CATALOG, async () => {
    const config = { provider: {} }
    await plugin.config(config)
    const models = config.provider.monkeycodeintl.models
    assert.equal(models["monkeycode-basic-qwen3-8-flash"].name, "Qwen3.8-Flash")
    assert.equal(models["monkeycode-basic-deepseek-v4-flash"].name, "DeepSeek-V4-Flash", "未上架但能用，不该带标记")
    for (const model of Object.values(models)) {
      assert.equal(/需 .* 档/.test(model.name), false, `${model.name} 不该带档位提示`)
    }
  })
})

test("configModels：MAGPIE_MONKEYCODE_HIDE_UNLISTED=1 时不列未上架条目", async () => {
  const plugin = await entry.MonkeyCodeIntlAuthPlugin({ client: {} })
  const before = process.env.MAGPIE_MONKEYCODE_HIDE_UNLISTED
  process.env.MAGPIE_MONKEYCODE_HIDE_UNLISTED = "1"
  try {
    await withCatalog("monkeycodeintl", CATALOG, async () => {
      const config = { provider: {} }
      await plugin.config(config)
      const ids = Object.keys(config.provider.monkeycodeintl.models)
      assert.equal(ids.includes("monkeycode-basic-deepseek-v4-flash"), false, "开关打开后 hidden 条目不列")
      assert.equal(ids.length, 2)
    })
  } finally {
    if (before === undefined) delete process.env.MAGPIE_MONKEYCODE_HIDE_UNLISTED
    else process.env.MAGPIE_MONKEYCODE_HIDE_UNLISTED = before
  }
})

/** 跑一次 loader.fetch，让上游回指定的状态与正文。 */
async function callWithUpstream(status, body) {
  const plugin = await entry.MonkeyCodeIntlAuthPlugin({ client: {} })
  const loader = await plugin.auth.loader(async () => AUTH)
  const original = globalThis.fetch
  globalThis.fetch = async () => new Response(body, { status, headers: { "content-type": "application/json" } })
  try {
    return await loader.fetch(`${loader.baseURL}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "deepseek-flash", messages: [{ role: "user", content: "hi" }], system: "x", max_tokens: 8 }),
    })
  } finally {
    globalThis.fetch = original
  }
}

test("loader.fetch：越权模型回 403 必须翻成 404，否则整个账号被当成登录失效", async () => {
  await withCatalog("monkeycodeintl", CATALOG, async () => {
    const denied = await callWithUpstream(403, "Forbidden")
    assert.equal(denied.status, 404, "模型级 403 必须变成 404（HOOKS 第七节）")

    const gone = await callWithUpstream(502, '{"error":{"message":"模型不存在或无权访问"}}')
    assert.equal(gone.status, 404, "『无权访问』也是模型级")

    // 凭据 / 签名问题仍然必须让宿主看到账号级错误，否则用户不知道该重新登录。
    const badSign = await callWithUpstream(403, '{"error":"invalid ohmyagent request"}')
    assert.equal(badSign.status, 403, "签名错属于账号级，不许吞成 404")

    const unauthorized = await callWithUpstream(401, "unauthorized")
    assert.equal(unauthorized.status, 401, "401 原样透传")

    const limited = await callWithUpstream(429, "rate limited")
    assert.equal(limited.status, 429, "限流原样透传，交给宿主换账号")
  })
})

/** 跑一次 loader.fetch，把真正发出去的东西截下来。 */
async function captureRequest(path, body) {
  const plugin = await entry.MonkeyCodeIntlAuthPlugin({ client: {} })
  const loader = await plugin.auth.loader(async () => AUTH)
  const calls = []
  const original = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), headers: new Headers(init?.headers ?? {}), body: String(init?.body ?? "") })
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } })
  }
  try {
    await loader.fetch(`${loader.baseURL}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })
  } finally {
    globalThis.fetch = original
  }
  return calls[0]
}

test("loader.fetch：/responses 缺 prompt 时补 instructions（不是 system）", async () => {
  await withCatalog("monkeycodeintl", CATALOG, async () => {
    const call = await captureRequest("/responses", {
      model: "monkeycode-basic-qwen3-8-flash",
      input: [{ role: "user", content: [{ type: "input_text", text: "hi" }] }],
      stream: true,
    })
    const sent = JSON.parse(call.body)
    assert.equal(sent.instructions, "You are a helpful assistant.", "Responses 只认 instructions")
    assert.equal(sent.system, undefined, "给 Responses 塞 system 等于没补")
    assert.equal(sent.model, "monkeycode-basic/qwen3.8-flash", "slug 必须换回平台原值")
    assert.match(call.headers.get("x-ohmyagent-signature"), /^v1=[0-9a-f]{64}$/)
    assert.equal(call.headers.get("x-api-key"), "oma_test")
    assert.equal(call.headers.get("authorization"), null, "宿主的 Bearer 头必须被丢掉")
  })
})

test("loader.fetch：/chat/completions 缺 prompt 时往 messages 里插 system", async () => {
  await withCatalog("monkeycodeintl", CATALOG, async () => {
    const call = await captureRequest("/chat/completions", {
      model: "monkeycode-basic-qwen3-8-flash",
      messages: [{ role: "user", content: "hi" }],
      stream: true,
    })
    const sent = JSON.parse(call.body)
    assert.equal(sent.messages[0].role, "system")
    assert.equal(sent.messages[0].content, "You are a helpful assistant.")
    assert.equal(sent.messages[1].content, "hi")
    assert.equal(sent.system, undefined, "Chat 不认顶层 system")
  })
})

test("loader.fetch：/messages 维持原样，补顶层 system", async () => {
  await withCatalog("monkeycodeintl", CATALOG, async () => {
    const call = await captureRequest("/messages", {
      model: "monkeycode-basic-deepseek-flash",
      messages: [{ role: "user", content: "hi" }],
      max_tokens: 16,
    })
    const sent = JSON.parse(call.body)
    assert.equal(sent.system, "You are a helpful assistant.")
    assert.equal(sent.instructions, undefined)
    assert.equal(sent.model, "monkeycode-basic/deepseek-flash")
  })
})

test("loader.fetch：目录还没拉到也把 slug 换回内置快照的上游 id", async () => {
  await withCatalog("monkeycodeintl", [], async () => {
    const call = await captureRequest("/messages", {
      model: "deepseek-flash",
      messages: [{ role: "user", content: "hi" }],
      system: "x",
      max_tokens: 16,
    })
    assert.equal(JSON.parse(call.body).model, "deepseek-flash", "没有 apiId 的内置条目保持原名")
  })
})

test("signingPrompt：Responses 的 instructions 是字符串也必须被签名", async () => {
  const { signingPrompt } = await import("../src/monkeycode/signing.mjs")
  // 实测踩过：只认数组 ⇒ 字符串被跳过 ⇒ prompt 空 ⇒ 签空串 ⇒ 网关 403
  // `invalid ohmyagent request`（同一条模型直连签名回 200）。
  assert.equal(signingPrompt({ instructions: "You are a helpful assistant." }), "You are a helpful assistant.")
  assert.equal(signingPrompt({ instructions: [{ type: "input_text", text: "a" }, { type: "input_text", text: "b" }] }), "a\nb")
  // 空字符串不算 prompt（继续往 messages / input 找）。
  assert.equal(signingPrompt({ instructions: "", input: [{ role: "developer", content: "d" }] }), "d")
})
