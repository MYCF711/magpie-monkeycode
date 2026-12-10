// tests/probe-safety.test.mjs —— 目录探测的安全边界
//
// 探测（probeVerdict）是刷新目录时的默认动作：对每条模型发一次最小请求，判
// ok / absent / unknown，**只有 absent 会被剔出列表**。所以「什么不算 absent」比
// 「什么算 absent」更要紧 —— 判错一个方向，代价不对称：
//   · 多留一条 absent ⇒ 用户点了报错，但列表还在；
//   · 误判一条 ok 为 absent ⇒ 模型直接消失；**全班误判 ⇒ 列表被写空**。
//
// 2026-12-10 上游 review 复现的三条：凭据级 403 被判成 absent（一次刷新写空目录）、
// 探测不带 UA（网关回 403 TM.*，又被上一行判成 absent）、探测绕过注入的 fetchImpl
// （所以前两条测不出来）。这个文件锁住修好的行为。
import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const { probeVerdict, probeCatalog, refreshCatalog, readCatalog } = await import("../src/monkeycode/catalog.mjs")
const { UA } = await import("../src/platform-http.mjs")

const site = {
  id: "monkeycodeintl",
  platformBaseUrl: "https://platform.example",
  gatewayBaseUrl: "https://gw.example/v1",
}
const credential = { access_token: "oma_x", signing_secret: "s".repeat(48) }
const model = { apiId: "monkeycode-basic/glm-5.3-flash", protocol: "anthropic" }

/** 目录条目：字段形状以平台 `GET /api/v1/users/models` 的真实响应为准。 */
function raw(id, name, extra = {}) {
  return {
    id,
    model: name,
    context_limit: 200_000,
    output_limit: 32_000,
    support_image: false,
    thinking_enabled: true,
    interface_type: "anthropic",
    is_hidden: false,
    is_free: false,
    ...extra,
  }
}

/** 在临时缓存目录里跑一段，跑完还原环境变量。 */
async function withCache(run) {
  const dir = mkdtempSync(join(tmpdir(), "magpie-probe-safety-"))
  const previous = process.env.MAGPIE_MONKEYCODE_CACHE_DIR
  process.env.MAGPIE_MONKEYCODE_CACHE_DIR = dir
  try {
    return await run(dir)
  } finally {
    if (previous === undefined) delete process.env.MAGPIE_MONKEYCODE_CACHE_DIR
    else process.env.MAGPIE_MONKEYCODE_CACHE_DIR = previous
    rmSync(dir, { recursive: true, force: true })
  }
}

test("probeVerdict：凭据 / 签名 / 风控类 403 判 unknown，不许把整条目录删空", async () => {
  // 凭据过期时**每一条**都 403。判成 absent 就是「刷新一次，模型全没」。
  const accountLevel = [
    '{"error":"invalid ohmyagent request"}',
    '{"error":"invalid signature"}',
    '{"error":"invalid api key"}',
    '{"error":"unauthorized"}',
    '{"error":"TM.00000001"}',
  ]
  for (const body of accountLevel) {
    const verdict = await probeVerdict(credential, site, model, {
      fetchImpl: async () => new Response(body, { status: 403 }),
    })
    assert.equal(verdict, "unknown", `${body} 是账号级 403，判 absent 会把整个目录写空`)
  }
  // 模型级 403（越权档位）与 404 仍然要剔出去 —— 列出来只会让人点了报错。
  const forbidden = await probeVerdict(credential, site, model, {
    fetchImpl: async () => new Response('{"error":"Forbidden"}', { status: 403 }),
  })
  assert.equal(forbidden, "absent")
  const missing = await probeVerdict(credential, site, model, {
    fetchImpl: async () => new Response('{"message":"模型不存在或无权访问"}', { status: 502 }),
  })
  assert.equal(missing, "absent")
  // 说不准的一律 unknown —— 一次抖动不该把好模型弄没。
  const overloaded = await probeVerdict(credential, site, model, {
    fetchImpl: async () => new Response('{"error":"model upstream overloaded, retry later"}', { status: 502 }),
  })
  assert.equal(overloaded, "unknown", "上游 5xx 不是「模型不存在」")
  const rateLimited = await probeVerdict(credential, site, model, {
    fetchImpl: async () => new Response("{}", { status: 429 }),
  })
  assert.equal(rateLimited, "unknown")
})

test("probeVerdict：探测请求必须带官方 UA（坑 30，漏带就是 403 TM.00000001）", async () => {
  let sent
  await probeVerdict(credential, site, model, {
    fetchImpl: async (url, init) => {
      sent = new Headers(init?.headers ?? {})
      return new Response("{}", { status: 200 })
    },
  })
  assert.equal(sent.get("user-agent"), UA, "不显式设置就是透传宿主的 magpie/<version>")
})

test("probeCatalog：默认判官要走调用方注入的 fetchImpl（否则测试与代理配置都被绕过）", async () => {
  const urls = []
  const probed = await probeCatalog(credential, site, [{ apiId: "u1", id: "m1", protocol: "anthropic" }], {
    fetchImpl: async (url) => {
      urls.push(String(url))
      return new Response("{}", { status: 200 })
    },
  })
  assert.deepEqual(urls, ["https://gw.example/v1/messages"], "注入的 fetchImpl 必须被探测复用")
  assert.equal(probed[0].verdict, "ok")
})

test("refreshCatalog：探测不挂在刷新返回路径上（登录不许被 N 个网关请求拖住）", async () => {
  await withCache(async () => {
    // 平台接口正常返回，网关探测**一直不回来**（模拟上游卡住）——只有 learn 到 abort 才结束。
    // 断言点：刷新在探测的 timeoutMs 之前就返回了。旧实现是 await 探测，这里会等满 2 秒。
    const fetchImpl = async (url, init) => {
      const href = String(url)
      if (href.endsWith("/api/v1/users/models")) {
        return new Response(JSON.stringify([raw("u1", "monkeycode-basic/glm-5.3-flash")]), { status: 200 })
      }
      if (href.endsWith("/api/v1/users/models/available")) {
        return new Response(JSON.stringify({ data: [] }), { status: 200 })
      }
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true })
      })
    }
    const started = Date.now()
    const ok = await refreshCatalog("session=1", site, { fetchImpl, credential, tier: "basic", timeoutMs: 2_000 })
    const elapsed = Date.now() - started
    assert.equal(ok, true)
    assert.ok(elapsed < 500, `刷新必须先把目录落盘、探测放后台：实测等了 ${elapsed}ms`)
    assert.equal(readCatalog(site.id)?.models.length, 1, "登录后立刻要能列出模型")
  })
})

test("configModels：探测把全部条目判成 absent 时退回原目录，不许交空列表（README 铁律 5）", async () => {
  await withCache(async (dir) => {
    writeFileSync(join(dir, "monkeycode-models-monkeycodeintl.json"), JSON.stringify({
      fetchedAt: Date.now(),
      tier: "basic",
      models: [
        { id: "glm-5-3-flash", apiId: "monkeycode-basic/glm-5.3-flash", name: "monkeycode-basic/glm-5.3-flash", protocol: "anthropic", context: 1048576, output: 32000, image: false, free: false, hidden: false, verdict: "absent" },
        { id: "deepseek-flash", apiId: "monkeycode-basic/deepseek-flash", name: "monkeycode-basic/deepseek-flash", protocol: "anthropic", context: 1048576, output: 32000, image: false, free: false, hidden: false, verdict: "absent" },
      ],
    }))
    const entry = await import("../index.mjs")
    const plugin = await entry.MonkeyCodeIntlAuthPlugin({ client: {} })
    const config = { provider: {} }
    await plugin.config(config)
    assert.ok(Object.keys(config.provider.monkeycodeintl.models).length > 0, "全班 absent 时不许交空列表")
  })
})

test("configModels：平台没给 context_limit 的条目不许报成 1M（Responses 通道没有 1M 证据）", async () => {
  await withCache(async (dir) => {
    writeFileSync(join(dir, "monkeycode-models-monkeycodeintl.json"), JSON.stringify({
      fetchedAt: Date.now(),
      tier: "basic",
      models: [{ id: "qwen3-8-flash", apiId: "monkeycode-basic/qwen3.8-flash", name: "monkeycode-basic/qwen3.8-flash", protocol: "openai_responses", context: 0, output: 0, image: false, free: false, hidden: false, verdict: "ok" }],
    }))
    const entry = await import("../index.mjs")
    const plugin = await entry.MonkeyCodeIntlAuthPlugin({ client: {} })
    const config = { provider: {} }
    await plugin.config(config)
    const listed = config.provider.monkeycodeintl.models["qwen3-8-flash"]
    assert.notEqual(listed.limit.context, 1_048_576, "没有实测证据就不许报 1M（报大了上游回 400 ⇒ magpie 判模型不可用）")
    assert.equal(listed.limit.context, 0, "0 = 让 magpie 自己去查模型库（HOOKS 十一之三）")
  })
})
