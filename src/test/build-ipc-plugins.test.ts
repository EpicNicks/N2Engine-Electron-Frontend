// Owner decision 3 (engine #480): the editor builds, or builds and runs, a project that lists native plugins only after
// the same question as before a host starts them (PluginTrust.forBuild), asked by the main process. The question's own
// rules are plugin-trust.test.ts's; this is the Build button's IPC and the decision's words.
import { test, describe, beforeEach, afterEach } from "node:test"
import * as assert from "node:assert/strict"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import type { IpcMain } from "electron"
import { NoPluginGateReason, registerBuildIpc } from "../main/build-ipc"
import type { N2BuildRunner } from "../main/n2build-runner"
import { PluginQuestion, PluginTrust, PluginTrustStore } from "../main/plugin-trust"
import { BuildState, Channels, HostState, InitialBuildState, IpcResult } from "../shared/api"

type Handler = (event: unknown, ...args: unknown[]) => Promise<IpcResult<unknown>>

class FakeIpcMain {
  handlers = new Map<string, Handler>()
  handle(channel: string, handler: Handler): void {
    this.handlers.set(channel, handler)
  }
}

const IdA = "11111111-2222-3333-4444-555555555555"

let base: string
beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), "n2-build-plugins-"))
})
afterEach(() => {
  fs.rmSync(base, { recursive: true, force: true })
})

function project(plugins: string[] | null): string {
  const dir = path.join(base, "game")
  fs.mkdirSync(dir, { recursive: true })
  const file = { formatVersion: 1, name: "G", projectId: IdA, ...(plugins ? { build: { plugins } } : {}) }
  fs.writeFileSync(path.join(dir, "project.n2proj"), JSON.stringify(file))
  return dir
}

/** The Build IPC over a fake runner, with a real PluginTrust whose dialog answers as the test says */
function setup(dir: string, answers: Array<boolean | null> = [], options: { gate?: boolean; host?: () => HostState; blocked?: () => string | null } = {}) {
  const ipc = new FakeIpcMain()
  const sender = { mainFrame: { url: "file:///page.html" } }
  const started: Array<{ request: unknown; projectDir: string; allowPlugins: boolean }> = []
  let state: BuildState = InitialBuildState
  const runner = {
    get state() {
      return state
    },
    start: (_script: string, request: unknown, projectDir: string, allowPlugins: boolean): BuildState => {
      started.push({ request, projectDir, allowPlugins })
      // Each fake build is over at once
      state = { ...InitialBuildState, status: "succeeded", id: started.length }
      return { ...state, status: "running" }
    },
  } as unknown as N2BuildRunner
  const questions: PluginQuestion[] = []
  const trust = new PluginTrust({
    store: new PluginTrustStore(path.join(base, "userData", "plugin-trust.json")),
    ask: async (question) => {
      questions.push(question)
      const answer = answers.shift()
      if (answer === undefined) throw new Error("unexpected question")
      return answer
    },
  })
  const host: HostState = { status: "running", mode: "local", launch: 1, projectPath: dir, message: null }
  registerBuildIpc(ipc as unknown as IpcMain, {
    page: { url: "file:///page.html", getEditor: () => sender as never },
    runner,
    hostState: options.host ?? (() => host),
    locate: () => ({ path: "/engine/tools/n2build/n2build.mjs", source: "setting", problem: null }),
    ...(options.gate === false ? {} : { plugins: trust }),
    ...(options.blocked ? { blocked: options.blocked } : {}),
  })
  const build = (request: unknown = { target: "linux", run: true }) =>
    ipc.handlers.get(Channels.buildStart)!({ sender, senderFrame: sender.mainFrame }, request)
  return { build, started, questions, trust }
}

describe("Build and native plugins", () => {
  test("a project that lists none is built without a question and without --allow-plugins", async () => {
    const t = setup(project(null))
    assert.equal((await t.build()).ok, true)
    assert.deepEqual(t.started.map((s) => s.allowPlugins), [false])
    assert.deepEqual(t.questions, [])
  })

  test("a page can't ask for --allow-plugins", async () => {
    const t = setup(project(null))
    assert.equal((await t.build({ target: "linux", run: false, allowPlugins: true })).ok, true)
    assert.deepEqual(t.started.map((s) => s.allowPlugins), [false])
  })

  test("while the plugins themselves are being built, Build refuses and asks nothing", async () => {
    const t = setup(project(["fast"]), [], { blocked: () => "The project's native plugins are being built" })
    const result = await t.build()
    assert.match(result.ok ? "" : result.error, /are being built/)
    assert.deepEqual([t.started, t.questions], [[], []])
  })

  test("unanswered: Build asks; Allow builds, and the next build doesn't ask again", async () => {
    const dir = project(["fast"])
    const t = setup(dir, [true])
    const first = await t.build({ target: "linux", run: false })
    assert.equal(first.ok, true)
    assert.deepEqual(t.questions, [{ projectDir: dir, plugins: ["fast"], review: false, current: null, previous: null }])
    assert.deepEqual(t.started.map((s) => [s.projectDir, s.allowPlugins]), [[dir, true]])
    // Build and Run, later: the answer holds, and n2build gets the flag again
    const later = setup(dir)
    assert.equal((await later.build()).ok, true)
    assert.deepEqual(later.started.map((s) => s.allowPlugins), [true])
  })

  test("Don't allow: nothing is built, and the error says why and where to change it", async () => {
    const dir = project(["fast", "paths"])
    const t = setup(dir, [false])
    const result = await t.build()
    assert.equal(result.ok, false)
    if (!result.ok) {
      assert.match(result.error, /Not built: this project lists native plugins \(fast, paths\) and you didn't allow them/)
      assert.match(result.error, /Project Settings > Native plugins/)
    }
    assert.equal(t.started.length, 0)
    // The answer is remembered: the next Build refuses again without asking
    const again = await t.build()
    assert.equal(again.ok, false)
    assert.equal(t.questions.length, 1)
  })

  test("a question closed without an answer builds nothing", async () => {
    const t = setup(project(["fast"]), [null])
    const result = await t.build()
    assert.equal(result.ok, false)
    if (!result.ok) assert.match(result.error, /there is no answer allowing them/)
    assert.equal(t.started.length, 0)
  })

  test("a changed plugin list asks again before building", async () => {
    const dir = project(["fast"])
    const t = setup(dir, [true, false])
    assert.equal((await t.build()).ok, true)
    project(["fast", "new"])
    assert.equal((await t.build()).ok, false)
    assert.deepEqual(t.questions[1].previous, ["fast"])
    assert.equal(t.started.length, 1)
  })

  test("a request n2build won't take is refused before anything is asked", async () => {
    const t = setup(project(["fast"]), [true])
    assert.equal((await t.build({ target: "web && calc", run: false })).ok, false)
    assert.deepEqual(t.questions, [])
  })

  test("a project closed while the question was open is not built", async () => {
    const dir = project(["fast"])
    let open = true
    const t = setup(dir, [true], {
      host: () => ({ status: "running", mode: "local", launch: 1, projectPath: open ? dir : null, message: null }),
    })
    const pending = t.build()
    open = false
    const result = await pending
    assert.equal(result.ok, false)
    assert.equal(t.started.length, 0)
  })

  test("without the question (no gate given), a project with plugins is never built", async () => {
    const t = setup(project(["fast"]), [], { gate: false })
    const result = await t.build()
    assert.deepEqual(result, { ok: false, error: NoPluginGateReason })
    assert.equal(t.started.length, 0)
    assert.equal((await setup(project(null), [], { gate: false }).build()).ok, true)
  })
})
