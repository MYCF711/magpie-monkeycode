// 浏览器会话登录的 CDP 生命周期回归；全部使用假 WebSocket，不启动真实浏览器。
//
// 用例取自 @Gotya-OFFCIAL 的 PR #11（`tests/session-login.test.mjs`），只保留
// 本次采纳的两处修复所对应的部分：
//   1. `selectPageTarget` —— 按登录 URL 的 origin 选 page target（issue #7）；
//   2. `cdpSend` / `connectWebSocket` 的 close / error / 超时清理。
// 未采纳的「断开原因四态分类」(`diagnosePageTargets` / `assertBrowserConnected`)
// 没有跟着进来，所以那几条断言一并删除 —— 保留它们会 import 到不存在的符号，
// 变成「测试绿了但测的不是这条代码」。
process.env.MAGPIE_MONKEYCODE_CACHE_DIR = "C:\\__magpie_test_cache__"

import test from "node:test"
import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { existsSync, rmSync } from "node:fs"

import {
  _internal,
  browserLogin,
  openControlledBrowser,
  readCookiesSilently,
  startBrowserLogin,
} from "../src/session-login.mjs"
import { _internal as chromiumInternal } from "../src/browser-login.mjs"

const { cdpSend, connectWebSocket } = _internal

class FakeWebSocket {
  constructor() {
    this.readyState = 1
    this.sent = []
    this.closeCalls = 0
    this.listeners = new Map()
  }

  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set())
    this.listeners.get(type).add(listener)
  }

  removeEventListener(type, listener) {
    this.listeners.get(type)?.delete(listener)
  }

  emit(type, event = {}) {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event)
  }

  send(raw) {
    this.sent.push(JSON.parse(raw))
  }

  close() {
    this.closeCalls += 1
    this.readyState = 3
  }

  listenerCount(type) {
    return this.listeners.get(type)?.size ?? 0
  }
}

function assertListenersCleared(ws) {
  for (const type of ["open", "message", "close", "error"]) assert.equal(ws.listenerCount(type), 0, `${type} 监听器必须清理`)
}

test("公开登录入口与 CDP 内部接口保持连通", () => {
  for (const fn of [browserLogin, openControlledBrowser, readCookiesSilently, startBrowserLogin]) {
    assert.equal(typeof fn, "function")
  }
  // `daily-claim-browser.mjs` 直接 import 这个符号：它必须是**模块导出**，
  // 不是只挂在 _internal 上 —— 改成私有就是加载期 SyntaxError，不是运行时才炸。
  assert.equal(typeof cdpSend, "function")
  assert.equal(typeof chromiumInternal.cdpSend, "function")
})

test("WebSocket 握手：open 返回原 socket，并清理定时器与监听器", async () => {
  for (const connect of [connectWebSocket, chromiumInternal.connectWebSocket]) {
    const ws = new FakeWebSocket()
    const pending = connect("ws://fake", { create: () => ws })
    ws.emit("open")
    assert.equal(await pending, ws)
    assert.equal(ws.closeCalls, 0)
    assertListenersCleared(ws)
  }
})

test("WebSocket 握手：close-only 会拒绝、关闭 socket 并清理监听器", async () => {
  for (const connect of [connectWebSocket, chromiumInternal.connectWebSocket]) {
    const ws = new FakeWebSocket()
    const pending = connect("ws://fake", { create: () => ws })
    const assertion = assert.rejects(pending, /握手期间关闭/)
    ws.emit("close")
    await assertion
    assert.equal(ws.closeCalls, 1)
    assertListenersCleared(ws)
  }
})

test("WebSocket 握手：无事件超时与构造器同步抛错都会 settle", async () => {
  for (const connect of [connectWebSocket, chromiumInternal.connectWebSocket]) {
    const ws = new FakeWebSocket()
    await assert.rejects(connect("ws://fake", { create: () => ws, timeoutMs: 5 }), /握手超时/)
    assert.equal(ws.closeCalls, 1)
    assertListenersCleared(ws)
    await assert.rejects(connect("ws://bad", {
      create: () => {
        throw new Error("bad websocket url")
      },
    }), /bad websocket url/)
  }
})

test("openControlledBrowser：握手 close-only 后 kill 子进程并删除临时 profile", async () => {
  const originalFetch = globalThis.fetch
  const originalWebSocket = globalThis.WebSocket
  const child = new EventEmitter()
  child.killed = false
  child.kill = () => {
    child.killed = true
  }
  let profile = ""
  class CloseOnlyWebSocket extends FakeWebSocket {
    constructor() {
      super()
      setImmediate(() => this.emit("close"))
    }
  }
  try {
    globalThis.fetch = async () => ({
      ok: true,
      json: async () => [{ id: "login", type: "page", url: "about:blank", webSocketDebuggerUrl: "ws://fake" }],
    })
    globalThis.WebSocket = CloseOnlyWebSocket
    await assert.rejects(openControlledBrowser({
      browser: { name: "Fake", path: "fake-browser" },
      spawnImpl: (path, args) => {
        profile = args.find((arg) => arg.startsWith("--user-data-dir=")).slice("--user-data-dir=".length)
        return child
      },
    }), /握手期间关闭/)
    assert.equal(child.killed, true)
    assert.ok(profile.includes("magpie-session-login-"))
    assert.equal(existsSync(profile), false, "临时 profile 必须在握手失败后删除")
  } finally {
    globalThis.fetch = originalFetch
    globalThis.WebSocket = originalWebSocket
    if (profile) rmSync(profile, { recursive: true, force: true })
  }
})

test("cdpSend：正常响应 settle，并清理 message/close/error 监听器", async () => {
  for (const send of [cdpSend, chromiumInternal.cdpSend]) {
    const ws = new FakeWebSocket()
    const pending = send(ws, 7, "Network.getAllCookies")
    ws.emit("message", { data: JSON.stringify({ id: 7, result: { cookies: [] } }) })
    assert.deepEqual(await pending, { cookies: [] })
    assert.deepEqual(ws.sent, [{ id: 7, method: "Network.getAllCookies", params: {} }])
    assertListenersCleared(ws)
  }
})

test("cdpSend：目标关闭或 WebSocket 错误会拒绝，不再永久等待", async () => {
  for (const send of [cdpSend, chromiumInternal.cdpSend]) {
    const closed = new FakeWebSocket()
    const onClosed = send(closed, 1, "Network.enable")
    const closedAssertion = assert.rejects(onClosed, /CDP WebSocket 已关闭/)
    closed.emit("close")
    await closedAssertion
    assertListenersCleared(closed)

    const failed = new FakeWebSocket()
    const onFailed = send(failed, 2, "Network.getAllCookies")
    const failedAssertion = assert.rejects(onFailed, /CDP WebSocket 错误/)
    failed.emit("error", new Error("boom"))
    await failedAssertion
    assertListenersCleared(failed)
  }
})

test("cdpSend：命令超时也会拒绝并清理，允许外层进入下一轮断开诊断", async () => {
  for (const send of [cdpSend, chromiumInternal.cdpSend]) {
    const ws = new FakeWebSocket()
    await assert.rejects(send(ws, 2, "Network.getAllCookies", {}, 5), /CDP 命令超时/)
    assertListenersCleared(ws)
  }
})

// ── 维护者补的用例（防「只修了作者那一种输入」）────────────────────────

test("cdpSend：多个 settle 路径只认第一个，后到的不重复结算也不抛", async () => {
  // 真机形态：夸克先发 error、紧跟着发 close，两者都会触发 finish。
  // 只测「单个事件能 settle」不足以锁住它 —— 第二次进 finish 必须被 settled 挡住。
  const ws = new FakeWebSocket()
  const pending = cdpSend(ws, 3, "Page.navigate")
  const assertion = assert.rejects(pending, /CDP WebSocket 错误/)
  ws.emit("error", new Error("boom"))
  assert.doesNotThrow(() => ws.emit("close"), "结算后的 close 不能再抛")
  assert.doesNotThrow(() => ws.emit("message", { data: JSON.stringify({ id: 1, result: {} }) }))
  await assertion
  assertListenersCleared(ws)
})

test("cdpSend：WebSocket 报错响应（带 error 字段）也拒绝，而不是当成成功", async () => {
  const ws = new FakeWebSocket()
  const pending = cdpSend(ws, 4, "Runtime.evaluate")
  ws.emit("message", { data: JSON.stringify({ id: 4, error: { message: "No target with given id" } }) })
  await assert.rejects(pending, /No target with given id/)
  assertListenersCleared(ws)
})

test("connectWebSocket：open 之后再来 error 不会二次结算", async () => {
  const ws = new FakeWebSocket()
  const pending = connectWebSocket("ws://fake", { create: () => ws })
  ws.emit("open")
  assert.equal(await pending, ws)
  // 握手成功后监听器已全摘掉，后续 close/error 不该再触发 settle（也不该抛）。
  assert.doesNotThrow(() => ws.emit("error", new Error("late")))
  assert.doesNotThrow(() => ws.emit("close"))
})
