// The screenshots of the editor manual (engine repo, docs/editor/), taken from the real editor on a demo project it makes
// itself, so they can be retaken after the editor changes. Needs a built editor (npm run build) and an N2EditorHost.
//
//   node scripts/screenshots.js --host <path to N2EditorHost> --out <the engine repo>/docs/assets/editor
//   (--n2build <tools/n2build/n2build.mjs> when --out is somewhere else)
//
// It starts the editor with its own user data folder (yours is not touched) and drives it through Chromium's debugging
// port: no extra packages. A window opens while it runs; leave it alone. Needs Node 22 or later (fetch and WebSocket).
const { spawn, spawnSync } = require("child_process")
const { randomBytes } = require("crypto")
const fs = require("fs")
const os = require("os")
const path = require("path")

const Width = 1440
const Height = 900

function option(name, fallback) {
  const at = process.argv.indexOf(`--${name}`)
  return at >= 0 ? process.argv[at + 1] : fallback
}

const hostPath = option("host", process.env.N2ENGINE_HOST)
const out = option("out")
// The engine's build tool, for the Build Settings picture: found from --out when that is inside the engine repo
const n2build = path.resolve(option("n2build", path.join(out ?? ".", "..", "..", "..", "tools", "n2build", "n2build.mjs")))
if (!hostPath || !fs.existsSync(hostPath) || !out) {
  console.error("Usage: node scripts/screenshots.js --host <N2EditorHost> --out <folder for the images>")
  process.exit(1)
}

const Script = `---@field speed number [0..360] Degrees per second
---@field axis "x"|"y"|"z" The axis it turns about
---@field glow Color Added to its colour
local Spinner = {}
Spinner.__index = Spinner

Spinner.SerializableFields = {
    speed = 45,
    axis = "y",
    glow = { default = Color(1, 0.6, 0.2, 1) },
}

function Spinner:OnUpdate()
    local turn = Quaternion.FromEulerAngles(0, math.rad(self.speed) * Time.deltaTime, 0)
    local body = self.gameObject:GetPositionable()
    body:SetRotation(turn * body:GetRotation())
end

return Spinner
`

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * In the page, just before a picture: the manual is public, so this machine's paths (they name its user) are replaced by
 * made-up ones, in the text and the fields on screen
 */
function neutralise(pairs) {
  // The pairs first, then any other path under a user folder
  const clean = (text) => pairs.reduce((t, [real, shown]) => t.split(real).join(shown), text).replace(/([A-Z]:\\Users\\)[^\\\s"]+/gi, "$1you")
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = clean(node.nodeValue)
    if (text !== node.nodeValue) node.nodeValue = text
  }
  for (const field of document.querySelectorAll("input, textarea")) {
    if (field.type !== "file" && clean(field.value) !== field.value) field.value = clean(field.value)
  }
}

/** The editor page over the Chrome DevTools Protocol */
class Page {
  /** [real, shown] pairs: paths of this machine that no picture may show */
  private = []

  constructor(socket) {
    this.socket = socket
    this.next = 0
    this.waiting = new Map()
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(event.data)
      const pending = this.waiting.get(message.id)
      if (!pending) return
      this.waiting.delete(message.id)
      if (message.error) pending.reject(new Error(message.error.message))
      else pending.resolve(message.result)
    })
  }

  send(method, params = {}) {
    const id = ++this.next
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject })
      this.socket.send(JSON.stringify({ id, method, params }))
    })
  }

  async evaluate(expression) {
    const { result, exceptionDetails } = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text)
    return result.value
  }

  /** Runs a function in the page with JSON arguments */
  call(fn, ...args) {
    return this.evaluate(`(${fn})(...${JSON.stringify(args)})`)
  }

  async waitFor(what, fn, ...args) {
    for (let i = 0; i < 150; i++) {
      const found = await this.call(fn, ...args)
      if (found) return found
      await sleep(100)
    }
    throw new Error(`Timed out waiting for ${what}`)
  }

  /** A real mouse click on the first visible element matching the selector (and, when given, containing the text) */
  async click(selector, text = "", count = 1) {
    const point = await this.waitFor(
      `${selector} ${text}`,
      (selector, text) => {
        for (const element of document.querySelectorAll(selector)) {
          if (element.textContent.includes(text)) element.scrollIntoView({ block: "nearest", inline: "nearest" })
          const box = element.getBoundingClientRect()
          if (box.width && box.height && element.textContent.includes(text)) return { x: box.x + box.width / 2, y: box.y + box.height / 2 }
        }
        return null
      },
      selector,
      text
    )
    for (let clickCount = 1; clickCount <= count; clickCount++) {
      await this.send("Input.dispatchMouseEvent", { type: "mousePressed", button: "left", clickCount, ...point })
      await this.send("Input.dispatchMouseEvent", { type: "mouseReleased", button: "left", clickCount, ...point })
    }
    await sleep(300)
  }

  /** Drags the nth element matching the selector by its middle (a splitter) */
  async drag(selector, dx, dy, nth = 0) {
    const from = await this.waitFor(selector, (selector, nth) => {
      const box = document.querySelectorAll(selector)[nth]?.getBoundingClientRect()
      return box && { x: box.x + box.width / 2, y: box.y + box.height / 2 }
    }, selector, nth)
    const send = (type, x, y) => this.send("Input.dispatchMouseEvent", { type, x, y, button: "left", buttons: 1, clickCount: 1 })
    await send("mousePressed", from.x, from.y)
    for (let step = 1; step <= 10; step++) await send("mouseMoved", from.x + (dx * step) / 10, from.y + (dy * step) / 10)
    await send("mouseReleased", from.x + dx, from.y + dy)
    await sleep(300)
  }

  /** Alt+drag from the middle of an element: the viewport's orbit */
  async orbit(selector, dx, dy) {
    const from = await this.waitFor(selector, (selector) => {
      const box = document.querySelector(selector)?.getBoundingClientRect()
      return box && { x: box.x + box.width / 2, y: box.y + box.height * 0.75 }
    }, selector)
    const send = (type, x, y) => this.send("Input.dispatchMouseEvent", { type, x, y, button: "left", buttons: 1, modifiers: 1, clickCount: 1 })
    await send("mousePressed", from.x, from.y)
    for (let step = 1; step <= 10; step++) await send("mouseMoved", from.x + (dx * step) / 10, from.y + (dy * step) / 10)
    await send("mouseReleased", from.x + dx, from.y + dy)
    await sleep(300)
  }

  async key(key, code, windowsVirtualKeyCode) {
    await this.send("Input.dispatchKeyEvent", { type: "keyDown", key, code, windowsVirtualKeyCode })
    await this.send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode })
    await sleep(300)
  }

  async shot(name) {
    await sleep(800)
    await this.call(neutralise, this.private)
    const { data } = await this.send("Page.captureScreenshot", { format: "png" })
    fs.writeFileSync(path.join(out, `${name}.png`), Buffer.from(data, "base64"))
    console.log(`${name}.png`)
  }
}

async function openPage(editor) {
  const port = await new Promise((resolve, reject) => {
    let output = ""
    editor.stderr.on("data", (chunk) => {
      output += chunk
      const listening = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(output)
      if (listening) resolve(listening[1])
    })
    editor.on("exit", (code) => reject(new Error(`The editor ended (${code}):\n${output}`)))
  })
  for (let i = 0; i < 100; i++) {
    const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
    const target = targets.find((t) => t.type === "page" && t.url.endsWith("index.html"))
    if (target) {
      const socket = new WebSocket(target.webSocketDebuggerUrl)
      await new Promise((resolve, reject) => {
        socket.addEventListener("open", resolve)
        socket.addEventListener("error", () => reject(new Error("Could not connect to the editor page")))
      })
      return new Page(socket)
    }
    await sleep(100)
  }
  throw new Error("The editor opened no page")
}

/** The demo scene, built through the page's own engine API */
async function buildDemo(script) {
  const engine = window.engine
  const place = (id, x, y, z, sx = 1, sy = 1, sz = 1) =>
    engine.setLocalTransform(id, { x, y, z }, { x: 0, y: 0, z: 0, w: 1 }, { x: sx, y: sy, z: sz })
  // A flat colour for each object, so they can be told apart (the preset shapes' renderers have one)
  const paint = async (id, r, g, b) => {
    const { entity } = await engine.getEntity(id)
    const shape = entity.components.find((c) => /Renderer$/.test(c.type))
    const field = Object.keys(shape.values).find((key) => /color/i.test(key))
    await engine.setComponentFields(id, shape.uuid, { [field]: { ...shape.values[field], r, g, b } })
  }
  await engine.createFolder("res://scripts")
  await engine.writeTextAsset("res://scripts/Spinner.lua", script)
  await engine.rescanAssets()
  const sun = await engine.createEntityEx("Sun", "", -1, "DirectionalLight")
  await engine.setLocalTransform(sun, { x: 0, y: 3, z: 0 }, { x: -0.4031, y: 0.2725, z: 0.1271, w: 0.8644 }, { x: 1, y: 1, z: 1 })
  const floor = await engine.createEntityEx("Floor", "", -1, "Cube")
  await place(floor, 0, -1, 0, 8, 0.2, 8)
  const crate = await engine.createEntityEx("Spinning crate", "", -1, "Cube")
  await place(crate, -1.2, 0, 0, 1.4, 1.4, 1.4)
  const ball = await engine.createEntityEx("Ball", "", -1, "Sphere")
  await place(ball, 1.6, 0, 0.5, 1.4, 1.4, 1.4)
  await paint(floor, 0.25, 0.28, 0.32)
  await paint(crate, 0.65, 0.4, 0.18)
  await paint(ball, 0.15, 0.45, 0.65)
  const component = await engine.addComponent(crate, "LuaComponent")
  const asset = await engine.getAssetInfo("res://scripts/Spinner.lua")
  await engine.setComponentFields(crate, component.componentId, { scriptUUID: asset.uuid })
  await engine.saveSceneToFile("")
}

/** Sets a field of a form as typing does */
async function fill(page, label, text) {
  await page.call((label) => {
    const field = [...document.querySelectorAll("label")].find((l) => l.textContent.trim().startsWith(label)).querySelector("input")
    field.focus()
    field.select()
  }, label)
  await page.send("Input.insertText", { text })
}

/** The switch in the toolbar on, and one step of an agent through n2-mcp, as an MCP client makes it */
async function agentStep(page, project, userData) {
  await page.call(() => [...document.querySelectorAll(".toolbar label")].find((l) => l.textContent.includes("AI agent")).querySelector("input").click())
  await sleep(1500)
  const bridge = spawn(process.execPath, [path.join(__dirname, "..", "dist", "n2-mcp.mjs"), "--electron", "--project", project, "--user-data", userData], { stdio: ["pipe", "pipe", "inherit"] })
  try {
    let id = 0
    let received = ""
    const waiting = new Map()
    bridge.stdout.on("data", (data) => {
      const lines = (received + data).split("\n")
      received = lines.pop()
      for (const line of lines.filter(Boolean)) {
        const message = JSON.parse(line)
        waiting.get(message.id)?.(message)
      }
    })
    const send = (message) => bridge.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`)
    const request = (method, params) =>
      new Promise((resolve, reject) => {
        const mine = ++id
        const timer = setTimeout(() => reject(new Error(`n2-mcp did not answer ${method}`)), 20000)
        waiting.set(mine, ({ result, error }) => {
          clearTimeout(timer)
          if (error || result.isError) reject(new Error(`n2-mcp: ${JSON.stringify(error ?? result.content)}`))
          else resolve(result)
        })
        send({ id: mine, method, params })
      })
    await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "screenshots", version: "1" } })
    send({ method: "notifications/initialized" })
    await request("tools/call", { name: "n2_create_entity", arguments: { name: "Placed by the agent" } })
    await sleep(500)
  } finally {
    bridge.kill()
  }
}

/** A host that builds, on this machine, which the editor sees as a remote one. Resolves its port */
function startBuildHost(project, token) {
  const host = spawn(hostPath, ["--project", project, "--port", "0", "--renderer", "software", "--token-env", "N2_SHOT_TOKEN", "--allow-builds"], {
    env: { ...process.env, N2_SHOT_TOKEN: token, ...(fs.existsSync(n2build) && { N2BUILD_PATH: n2build }) },
    stdio: ["ignore", "pipe", "pipe"],
  })
  const port = new Promise((resolve, reject) => {
    let said = ""
    const read = (data) => {
      said += data
      const ready = /N2EditorHost ready port=(\d+)/.exec(said)
      if (ready) resolve(ready[1])
    }
    host.stdout.on("data", read)
    host.stderr.on("data", read)
    host.on("exit", () => reject(new Error(`The build host ended: ${said.slice(-500)}`)))
    setTimeout(() => reject(new Error("The build host was not ready in time")), 30000).unref()
  })
  return { host, port }
}

async function main() {
  fs.mkdirSync(out, { recursive: true })
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "n2-screenshots-"))
  const project = path.join(temp, "Demo")
  const userData = path.join(temp, "editor")
  const created = spawnSync(hostPath, ["--create", project, "--name", "Demo"], { encoding: "utf8" })
  if (created.status !== 0) throw new Error(`Could not make the demo project: ${created.stderr}`)
  fs.mkdirSync(userData)
  fs.writeFileSync(path.join(userData, "recent-projects.json"), JSON.stringify([project]))

  const electron = require("electron") // the path of the executable, outside Electron
  const editor = spawn(electron, [path.join(__dirname, ".."), "--remote-debugging-port=0", `--user-data-dir=${userData}`], {
    env: { ...process.env, N2ENGINE_HOST: path.resolve(hostPath), ...(fs.existsSync(n2build) && { N2BUILD_PATH: n2build }) },
    stdio: ["ignore", "ignore", "pipe"],
  })
  let page
  let buildHost
  try {
    page = await openPage(editor)
    page.private = [
      [path.resolve(hostPath), "C:\\N2Engine\\N2EditorHost.exe"],
      [project, "C:\\Projects\\Demo"],
      [path.resolve(n2build, "..", "..", ".."), "C:\\N2Engine"],
      [temp, "C:\\Temp"],
      [os.homedir(), "C:\\Users\\you"],
    ]
    await page.send("Emulation.setDeviceMetricsOverride", { width: Width, height: Height, deviceScaleFactor: 1, mobile: false })

    await page.waitFor("the welcome screen", () => !!document.querySelector(".recent-open"))
    await page.shot("welcome")
    await page.click(".mode-switch button", "Remote engine")
    await page.shot("remote-connect")
    await page.click(".mode-switch button", "Local engine")

    await page.click(".recent-open", "Demo")
    await page.waitFor("the editor", () => !!document.querySelector(".toolbar .scene-name"))
    await sleep(1500)
    await page.call(buildDemo, Script)
    await page.drag(".splitter.vertical", -120, 0, 1) // room for the right column's tabs and fields
    await page.click('[role="treeitem"], .hierarchy-row, .tree-row', "Spinning crate")
    await page.key("f", "KeyF", 70)
    await page.orbit("canvas", 90, 70)
    await page.shot("window")

    await page.click('[data-tab-id="inspector"]')
    // Down to the script's fields, which the field comments describe
    await page.waitFor("the script's fields", () => {
      const label = [...document.querySelectorAll("label")].find((l) => l.textContent.trim() === "Speed")
      label?.scrollIntoView({ block: "center" })
      return !!label
    })
    await page.shot("inspector")

    await page.click(".asset-name", "scripts")
    await page.click(".asset-name", "Spinner", 2)
    await page.waitFor("the script editor", () => !!document.querySelector(".cm-content"))
    await page.drag(".splitter.horizontal", 0, -320)
    await page.shot("script-editor")
    await page.drag(".splitter.horizontal", 0, 320)

    await page.click(".toolbar button", "Play")
    await sleep(4000)
    await page.shot("play")
    await page.click(".toolbar button", "Stop")

    // Taller, so the settings panels show more than their first rows
    await page.send("Emulation.setDeviceMetricsOverride", { width: Width, height: 1200, deviceScaleFactor: 1, mobile: false })
    for (const [tab, name] of [["buildSettings", "build-settings"], ["projectSettings", "project-settings"]]) {
      await page.click(`[data-tab-id="${tab}"]`)
      await page.shot(name)
    }
    await page.click("button", "Native plugins")
    await page.waitFor("the plugin section", () => !!document.querySelector(".plugin-store"))
    await page.shot("native-plugins")

    await page.send("Emulation.setDeviceMetricsOverride", { width: Width, height: Height, deviceScaleFactor: 1, mobile: false })
    await page.click(".toolbar button", "Window")
    await page.click(".context-menu button, [role=menuitem]", "Preferences...")
    await page.shot("preferences")
    await page.key("Escape", "Escape", 27)

    await agentStep(page, project, userData)
    await page.click('[data-tab-id="history"]')
    await page.waitFor("the agent's step", () => {
      const step = [...document.querySelectorAll("*")].find((e) => e.childElementCount === 0 && e.textContent.startsWith("AI: "))
      step?.scrollIntoView({ block: "center" })
      return !!step
    })
    await page.shot("agent")

    // Last: it leaves the project
    const remoteProject = path.join(temp, "Remote")
    spawnSync(hostPath, ["--create", remoteProject, "--name", "Demo"])
    const token = randomBytes(24).toString("hex")
    const started = startBuildHost(remoteProject, token)
    buildHost = started.host
    const port = await started.port
    page.private.unshift([remoteProject, "/srv/projects/demo"])
    await page.click(".toolbar button", "Save scene")
    await page.click(".toolbar button", "Projects")
    await page.click(".mode-switch button", "Remote engine")
    await page.click("button, label", "Direct address (TLS)")
    await fill(page, "Host address", "127.0.0.1")
    await fill(page, "Port", port)
    await page.call(() => [...document.querySelectorAll("label")].find((l) => l.textContent.includes("TLS (the host")).querySelector("input").click())
    await fill(page, "Access token", token)
    await page.click("button[type=submit]", "Connect")
    await page.waitFor("the remote project", () => !!document.querySelector(".toolbar .scene-name"))
    await page.send("Emulation.setDeviceMetricsOverride", { width: Width, height: 1200, deviceScaleFactor: 1, mobile: false })
    await page.call(buildDemo, Script)
    await page.click('[data-tab-id="buildSettings"]')
    await sleep(3000)
    await page.call(() => [...document.querySelectorAll("button")].find((b) => b.textContent.trim() === "Build").scrollIntoView({ block: "end" }))
    await page.shot("remote-build")
  } catch (error) {
    console.log(`Failed: ${error.message}`)
    if (page) await page.shot("failure").catch(() => {})
    throw error
  } finally {
    if (page) void page.send("Browser.close").catch(() => {}) // the answer may never come
    await Promise.race([new Promise((resolve) => editor.on("exit", resolve)), sleep(5000)])
    editor.kill()
    buildHost?.kill()
    await sleep(1000)
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 })
  }
}

main().catch((error) => {
  console.error(error.message)
  process.exitCode = 1
})
