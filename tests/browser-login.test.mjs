// 单测不许读开发机上的真实账号缓存（可能是「探测后全不可用 ⇒ 空表」）。
process.env.MAGPIE_MONKEYCODE_CACHE_DIR = "C:\__magpie_test_cache__"
// 受控浏览器登录：候选排序、pickCookie、等文件。真启动浏览器不在单测里跑。
import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const { browserCandidates, controlledBrowserArgs, findBrowser, selectCookies, selectPageTarget, waitForFile } = await import("../src/browser-login.mjs")

test("Windows 候选：注册表命中优先，Chrome 在 Edge 前，国产浏览器在列", () => {
  const env = {
    LOCALAPPDATA: "C:\\Users\\x\\AppData\\Local",
    APPDATA: "C:\\Users\\x\\AppData\\Roaming",
    PROGRAMFILES: "C:\\Program Files",
    "PROGRAMFILES(X86)": "C:\\Program Files (x86)",
  }
  const lookup = (exe) => (exe === "360ChromeX.exe" ? "C:\\360\\360ChromeX.exe" : "")
  const list = browserCandidates({ platform: "win32", env, lookup })
  const names = list.map((b) => b.name)
  assert.equal(list[0].path, "C:\\360\\360ChromeX.exe", "注册表命中的 360 极速应排最前")
  assert.ok(names.indexOf("Chrome") < names.indexOf("Edge"), "Chrome 在 Edge 之前")
  assert.ok(names.some((n) => n.includes("QQ")), "QQ 浏览器在候选里")
  assert.ok(list.every((b) => b.path), "候选不应有空路径")
})

test("findBrowser 只返回真实存在的候选；找不到返回 null", () => {
  const env = { PROGRAMFILES: "C:\\PF", LOCALAPPDATA: "C:\\L" }
  const chrome = join("C:\\PF", "Google", "Chrome", "Application", "chrome.exe")
  const found = findBrowser({
    platform: "win32",
    env,
    lookup: () => "",
    exists: (p) => p === chrome,
  })
  assert.equal(found.name, "Chrome")
  assert.equal(findBrowser({ platform: "win32", env, lookup: () => "", exists: () => false }), null)
})

// ── CDP page target 选择（来自 @Gotya-OFFCIAL 的 PR #11，issue #7）──────────

function internalLike() {
  return { id: "internal", type: "page", url: "uccd://qwen.voice-agent/renderer/index", webSocketDebuggerUrl: "ws://internal" }
}

test("CDP page 选择：按登录 URL 的 origin，不用内部页首位；严格模式不兜底", () => {
  // 夸克 / UC 会把自己的内部页插在 /json/list 首位，并随后回收登录 page target。
  const internal = { id: "internal", type: "page", url: "uccd://qwen.voice-agent/renderer/index", webSocketDebuggerUrl: "ws://internal" }
  const login = { id: "login", type: "page", url: "https://baizhi.cloud/sign-in?redirect=%2Fc", webSocketDebuggerUrl: "ws://login" }
  const worker = { id: "worker", type: "service_worker", url: "https://baizhi.cloud/worker.js", webSocketDebuggerUrl: "ws://worker" }
  assert.equal(selectPageTarget([internal, login, worker], "https://baizhi.cloud/console/").id, "login")
  assert.equal(selectPageTarget([internal], "https://baizhi.cloud/console/").id, "internal", "初始连接保留首项兜底")
  assert.equal(selectPageTarget([internal], "https://baizhi.cloud/console/", { fallback: false }), undefined)
  assert.equal(selectPageTarget([internal, { ...login, url: "about:blank" }], "about:blank").url, "about:blank")
})

// 维护者补的用例：上面那条只覆盖「首项是内部页」，换个输入就可能漏。
test("CDP page 选择：只认 page 类型，service_worker 与缺 ws 地址的候选都跳过", () => {
  const worker = { id: "w", type: "service_worker", url: "https://x/sign-in", webSocketDebuggerUrl: "ws://w" }
  const noWs = { id: "n", type: "page", url: "https://x/sign-in" }
  const good = { id: "g", type: "page", url: "https://x/what", webSocketDebuggerUrl: "ws://g" }
  // 同源那个是 service_worker / 没有 ws 地址 ⇒ 不能选中，退回首个合法 page。
  assert.equal(selectPageTarget([worker, noWs, good], "https://x/sign-in").id, "g")
  assert.equal(selectPageTarget([], "https://x/sign-in"), undefined)
  assert.equal(selectPageTarget(null, "https://x/sign-in"), undefined)
  assert.equal(selectPageTarget([internalLike()], "about:blank", { fallback: false }), undefined)
})

test("CDP page 选择：登录 URL 不是 http(s) 时不按 origin 匹配（不拿空 origin 撞一切）", () => {
  const a = { id: "a", type: "page", url: "chrome://newtab/", webSocketDebuggerUrl: "ws://a" }
  const b = { id: "b", type: "page", url: "https://real/", webSocketDebuggerUrl: "ws://b" }
  // file: / data: 这类符合「没有可比较的 origin」：按 fallback 取首项。
  assert.equal(selectPageTarget([a, b], "file:///C:/x.html").id, "a")
  assert.equal(selectPageTarget([a, b], "file:///C:/x.html", { fallback: false }), undefined)
  // 同源但路径不同，仍要选中同源那条。
  assert.equal(selectPageTarget([a, { ...b, url: "https://real/other" }], "https://real/login").id, "b")
})

test("selectCookies 只取需要的名字，忽略空值，拼成 Cookie header", () => {
  const cookies = [
    { name: "sid", value: "abc" },
    { name: "uid", value: "42" },
    { name: "other", value: "no" },
    { name: "empty", value: "" },
  ]
  assert.deepEqual(selectCookies(cookies, ["sid", "uid", "empty"]), {
    header: "sid=abc; uid=42",
    found: { sid: "abc", uid: "42" },
  })
  assert.deepEqual(selectCookies(null, ["sid"]), { header: "", found: {} })
})

test("controlledBrowserArgs：默认有头，headless:true 才加 --headless=new", () => {
  const headed = controlledBrowserArgs({ port: 9222, profileDir: "C:\tmp\p", url: "https://x/" })
  assert.ok(!headed.some((arg) => arg.startsWith("--headless")), "登录默认必须有头")
  assert.ok(headed.includes("--remote-debugging-port=9222"))
  assert.ok(headed.includes("--user-data-dir=C:\tmp\p"))
  assert.equal(headed.at(-1), "https://x/")

  const headless = controlledBrowserArgs({ port: 9223, profileDir: "C:\tmp\q", headless: true })
  assert.ok(headless.includes("--headless=new"), "自动化领取必须无头")
  assert.ok(headless.includes("--window-size=1440,900"), "默认 780×580 的窗口尺寸本身就是指纹")
  assert.equal(headless.at(-1), "about:blank")
  assert.ok(!headed.includes("--headless=new"))
})

test("waitForFile：文件出现返回 true，超时返回 false", async () => {
  const dir = mkdtempSync(join(tmpdir(), "magpie-browser-"))
  const file = join(dir, "ready")
  const pending = waitForFile(file, 500, 20)
  setTimeout(() => writeFileSync(file, "1"), 50)
  try {
    assert.equal(await pending, true)
    assert.equal(await waitForFile(join(dir, "missing"), 30, 10), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
