// Building the project's native plugins from the editor, in the main process: who may start it, the question it asks, and
// which files the page can have opened.
import { test, describe, beforeEach, afterEach } from "node:test"
import * as assert from "node:assert/strict"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import type { IpcMain } from "electron"
import type { N2BuildRunner } from "../main/n2build-runner"
import { OtherBuildReason, ReportedSources, codeEditorUrl, openSourceFile, registerPluginBuildIpc, sourceToOpen } from "../main/plugin-build"
import type { BuildGate } from "../main/plugin-trust"
import { BuildDiagnostic, BuildState, Channels, HostState, InitialBuildState, IpcResult, SourcePlace } from "../shared/api"

type Handler = (event: unknown, ...args: unknown[]) => Promise<IpcResult<unknown>>

let dir: string
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "n2-plugin-build-"))
  fs.mkdirSync(path.join(dir, "src"))
  for (const file of ["Dice.cs", "tool.exe", "run.bat"]) fs.writeFileSync(path.join(dir, "src", file), "x")
})
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

const found = (file: string): BuildDiagnostic => ({ type: "diagnostic", plugin: "ship", severity: "error", message: "m", file })
const state = (id: number): BuildState => ({ ...InitialBuildState, status: "running", id })

function setup(options: { gate?: BuildGate; host?: Partial<HostState>; other?: boolean } = {}) {
  const handlers = new Map<string, Handler>()
  const sender = { mainFrame: { url: "file:///page.html" } }
  const host: HostState = { status: "running", mode: "local", launch: 1, projectPath: dir, message: null, ...options.host }
  const started: string[] = []
  const opened: SourcePlace[] = []
  const asked: string[] = []
  const sources = new ReportedSources()
  const t = { host, started, opened, asked, sources, running: false, other: options.other ?? false, whileAsked: () => {} }
  registerPluginBuildIpc({ handle: (channel: string, handler: Handler) => handlers.set(channel, handler) } as unknown as IpcMain, {
    page: { url: "file:///page.html", getEditor: () => sender as never },
    runner: {
      get running() {
        return t.running
      },
      state: InitialBuildState,
      startPlugins: (_script: string, projectDir: string) => {
        if (t.running) throw new Error("The plugins are being built already")
        started.push(projectDir)
        return state(started.length)
      },
    } as unknown as N2BuildRunner,
    sources,
    hostState: () => host,
    locate: () => ({ path: "/n2build.mjs", source: "setting", problem: null }),
    plugins: {
      forBuild: async (projectDir) => {
        asked.push(projectDir)
        t.whileAsked()
        return options.gate ?? { allowPlugins: true }
      },
    },
    blocked: () => (t.other ? OtherBuildReason : null),
    open: async (place) => void opened.push(place),
  })
  const call = async (channel: string, ...args: unknown[]): Promise<string> => {
    const result = await handlers.get(channel)!({ sender, senderFrame: sender.mainFrame }, ...args)
    return result.ok ? "ok" : result.error
  }
  return { ...t, t, start: () => call(Channels.pluginBuildStart), open: (place: unknown) => call(Channels.pluginBuildOpenSource, place) }
}

describe("starting a build of the plugins", () => {
  test("the open project's, after the question every native plugin needs", async () => {
    const s = setup()
    assert.equal(await s.start(), "ok")
    assert.deepEqual([s.asked, s.started], [[dir], [dir]])
  })

  test("refused: not allowed, no plugins, a list no host takes, no project", async () => {
    assert.equal(await setup({ gate: { refused: "You didn't allow them" } }).start(), "You didn't allow them")
    assert.match(await setup({ gate: { allowPlugins: false } }).start(), /lists no native plugins/)
    const bad = setup({ gate: { allowPlugins: false }, host: { pluginTrust: { plugins: [], answer: null, hostAllowed: false, listError: "build.plugins must be a list" } } })
    assert.equal(await bad.start(), "build.plugins must be a list")
    assert.match(await setup({ host: { projectPath: null } }).start(), /Open a project/)
  })

  test("a remote project's plugins are its host's business, and nothing is asked", async () => {
    const s = setup({ host: { mode: "remote" } })
    assert.match(await s.start(), /built on its host/)
    assert.deepEqual([s.asked, s.started], [[], []])
  })

  test("never beside a build of Build Settings, also one that starts while the question is open", async () => {
    const s = setup({ other: true })
    assert.match(await s.start(), /A build is running/)
    assert.deepEqual(s.asked, [])
    const late = setup()
    late.t.whileAsked = () => void (late.t.other = true)
    assert.match(await late.start(), /A build is running/)
    assert.deepEqual(late.started, [])
  })

  test("a second click asks nothing; a project that was closed at the question isn't built", async () => {
    const s = setup()
    s.t.running = true
    assert.match(await s.start(), /being built already/)
    assert.deepEqual(s.asked, [])
    const closed = setup()
    closed.t.whileAsked = () => void (closed.host.projectPath = path.join(dir, "other"))
    assert.match(await closed.start(), /the project changed/)
    assert.deepEqual(closed.started, [])
  })
})

describe("opening a file a build named", () => {
  test("only a source file of the last build, while its project is open", async () => {
    const s = setup()
    s.sources.update({ state: state(1), events: [found("src/Dice.cs"), found("src/tool.exe"), found("src/run.bat"), found("src/Gone.cs")] })
    assert.match(await s.open({ file: "src/Dice.cs" }), /another project/, "nothing was built yet")
    await s.start()
    assert.equal(await s.open({ file: "src/Dice.cs", line: 10, column: 5 }), "ok")
    assert.deepEqual(s.opened, [{ file: path.join(dir, "src", "Dice.cs"), line: 10, column: 5 }])
    assert.match(await s.open({ file: "src/Other.cs" }), /named no such file/)
    assert.match(await s.open({ file: "../../secret.txt" }), /named no such file/)
    assert.match(await s.open({ file: "src/tool.exe" }), /not a source file/)
    assert.match(await s.open({ file: "src/run.bat" }), /not a source file/)
    assert.match(await s.open({ file: "src/Gone.cs" }), /Not found/)
    for (const bad of [null, "src/Dice.cs", { file: 3 }]) assert.match(await s.open(bad), /named no such file/)
    s.host.projectPath = path.join(dir, "other")
    assert.match(await s.open({ file: "src/Dice.cs" }), /another project/)
    assert.equal(s.opened.length, 1)
  })

  test("the next build forgets the files of the one before", () => {
    const sources = new ReportedSources(2)
    sources.update({ state: state(1), events: [found("a.cs"), found("b.cs"), found("c.cs")] })
    assert.deepEqual(["a.cs", "b.cs", "c.cs"].map((f) => sources.has(f)), [true, true, false], "at most as many as it keeps")
    sources.update({ state: state(2), events: [] })
    assert.equal(sources.has("a.cs"), false)
  })

  test("a line that is none is left out, and so is its column", () => {
    const any = { has: () => true }
    const file = path.join(dir, "src", "Dice.cs")
    assert.deepEqual(sourceToOpen({ file: "src/Dice.cs", line: "10; calc", column: 5 }, dir, any), { file })
    assert.deepEqual(sourceToOpen({ file: "src/Dice.cs", line: 2, column: -1 }, dir, any), { file, line: 2 })
  })

  test("Visual Studio Code gets the line; without it the system's program gets the file, and its refusal is said", async () => {
    assert.equal(codeEditorUrl({ file: "C:\\My Game\\src\\a#b.cs", line: 10, column: 5 }), "vscode://file/C:/My%20Game/src/a%23b.cs:10:5")
    assert.equal(codeEditorUrl({ file: "/home/me/a.cs", line: 3 }), "vscode://file/home/me/a.cs:3")
    const calls: string[] = []
    const deps = (handler: string, problem = "") => ({
      handlerOf: () => handler,
      openExternal: async (url: string) => void calls.push(url),
      openPath: async (file: string) => (calls.push(file), problem),
    })
    await openSourceFile({ file: "/a.cs", line: 3 }, deps("Visual Studio Code"))
    await openSourceFile({ file: "/a.cs", line: 3 }, deps(""))
    assert.deepEqual(calls, ["vscode://file/a.cs:3", "/a.cs"])
    await assert.rejects(openSourceFile({ file: "/a.cs" }, deps("", "no application")), /Couldn't open \/a.cs: no application/)
  })
})
