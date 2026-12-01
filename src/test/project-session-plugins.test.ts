// --allow-plugins through the editor's own launchers: the host arguments, ProjectSession (the edit host, restarts and
// remotes) and PlaySession (the game). The decision itself is plugin-trust.test.ts's.
import { test, describe } from "node:test"
import * as assert from "node:assert/strict"
import * as path from "node:path"
import type { PluginsInfo } from "../protocol/protocol.generated"
import type { ConnectionState, HostState, PlayState } from "../shared/api"
import { HostExit, HostProcess, LaunchOptions, buildHostArgs } from "../main/host-launcher"
import type { PluginLaunch } from "../main/plugin-trust"
import { PluginGate, ProjectSession, TunnelHandle } from "../main/project-session"
import { PlayConnection, PlaySession, PlaySessionDeps } from "../main/play-session"

describe("buildHostArgs and --allow-plugins", () => {
  test("only exactly true adds the flag, to an edit host and a play host alike", () => {
    assert.ok(!buildHostArgs("p").includes("--allow-plugins"))
    assert.ok(!buildHostArgs("p", { allowPlugins: false }).includes("--allow-plugins"))
    assert.ok(!buildHostArgs("p", { allowPlugins: "yes" as unknown as boolean }).includes("--allow-plugins"))
    assert.equal(buildHostArgs("p", { allowPlugins: true }).filter((a) => a === "--allow-plugins").length, 1)
    const play = buildHostArgs("p", { allowPlugins: true, playFile: "s.scene" })
    assert.ok(play.includes("--allow-plugins") && play.includes("--play"))
    assert.deepEqual(buildHostArgs("p", { allowPlugins: true }), [
      "--project", "p", "--port", "0", "--token-env", "N2_EDITOR_TOKEN", "--allow-plugins", "--exit-on-disconnect",
      "--exit-on-stdin-eof",
    ])
  })

  test("a project folder called --allow-plugins is a folder, not the flag's source", () => {
    // The folder is the value of --project: the host reads a value starting with -- as a missing one and refuses
    assert.deepEqual(buildHostArgs("--allow-plugins").slice(0, 2), ["--project", "--allow-plugins"])
  })
})

class FakeHost {
  exitInfo: HostExit | null = null
  private listeners: Array<(exit: HostExit) => void> = []
  pid = 7
  lastOutput = ""
  constructor(
    readonly port: number,
    readonly token: string
  ) {}
  get exited(): boolean {
    return this.exitInfo !== null
  }
  get exit(): HostExit | null {
    return this.exitInfo
  }
  onExit(listener: (exit: HostExit) => void): void {
    if (this.exitInfo) listener(this.exitInfo)
    else this.listeners.push(listener)
  }
  kill(): void {
    if (this.exitInfo) return
    this.exitInfo = { code: null, signal: "SIGTERM" }
    this.listeners.splice(0).forEach((l) => l(this.exitInfo!))
  }
}

const launchOf = (flag: boolean, answer: "allowed" | "declined" | null, plugins = ["x"]): PluginLaunch => ({
  flag,
  state: { plugins, answer },
})

/** A gate that answers as the test says and records what it was asked */
function fakeGate() {
  const calls: string[] = []
  const gate = {
    launch: { flag: false, state: null } as PluginLaunch,
    reviewAnswer: null as PluginLaunch | null,
    fail: false,
    async forLaunch(dir: string): Promise<PluginLaunch> {
      calls.push(`launch ${dir}`)
      if (gate.fail) throw new Error("broken record")
      return gate.launch
    },
    async review(dir: string): Promise<PluginLaunch | null> {
      calls.push(`review ${dir}`)
      return gate.reviewAnswer
    },
  }
  return { gate: gate satisfies PluginGate, calls }
}

function sessionSetup(gate?: PluginGate) {
  const states: HostState[] = []
  const launches: LaunchOptions[] = []
  const logs: string[] = []
  let root: string | null = null
  const session = new ProjectSession({
    files: {
      open: (dir: string) => (root = `real:${dir}`),
      close: () => {
        root = null
      },
      get rootPath() {
        return root
      },
    },
    recent: { add: () => {} },
    settings: { require: () => "N2EditorHost", readyTimeoutMs: () => 1000 },
    engine: {
      connectTo: async (): Promise<ConnectionState> => ({ connected: true, epoch: 1, serverInfo: null }),
      disconnect: () => {},
      close: () => {},
    },
    publish: (s) => states.push(s),
    launch: async (options) => {
      launches.push(options)
      return new FakeHost(5000 + launches.length, `t${launches.length}`) as unknown as HostProcess
    },
    openTunnel: async () => ({ localPort: 6000, exit: null, pid: 1, lastOutput: "", onExit: () => {}, kill: () => {} }) as TunnelHandle,
    probe: async () => ({ create: false }),
    log: (message) => logs.push(message),
    ...(gate ? { plugins: gate } : {}),
  })
  return { session, states, launches, logs }
}

describe("ProjectSession and native plugins", () => {
  test("without a gate no host ever gets the flag, and the state has no plugin key", async () => {
    const { session, launches, states } = sessionSetup()
    await session.openProject("C:\\A")
    await session.restartHost()
    for (const launch of launches) assert.ok(!("allowPlugins" in launch), "the option is absent, not just false")
    for (const s of states) assert.ok(!("pluginTrust" in s))
    assert.equal(await session.allowPluginsFor("real:C:\\A"), false)
    await assert.rejects(session.reviewPluginTrust(), /not available/)
  })

  test("every start of a local host asks the gate with the real folder, and the flag follows its answer", async () => {
    const { gate, calls } = fakeGate()
    gate.launch = launchOf(true, "allowed")
    const { session, launches, states } = sessionSetup(gate)
    await session.openProject("C:\\A")
    assert.equal(launches[0].allowPlugins, true)
    assert.deepEqual(session.state.pluginTrust, { plugins: ["x"], answer: "allowed", hostAllowed: true })
    assert.deepEqual(states[0].pluginTrust, session.state.pluginTrust, "published with the starting state")
    gate.launch = launchOf(false, "declined")
    await session.restartHost()
    assert.ok(!("allowPlugins" in launches[1]))
    assert.deepEqual(session.state.pluginTrust, { plugins: ["x"], answer: "declined", hostAllowed: false })
    assert.deepEqual(calls, ["launch real:C:\\A", "launch real:C:\\A"])
  })

  test("a gate that fails passes no flag and the project still opens", async () => {
    const { gate } = fakeGate()
    gate.fail = true
    const { session, launches, logs } = sessionSetup(gate)
    await session.openProject("A")
    assert.ok(!("allowPlugins" in launches[0]))
    assert.equal(session.state.status, "running")
    assert.ok(logs.some((l) => l.includes("broken record")))
  })

  test("a remote engine is never asked about, gets no state, and can't be reviewed", async () => {
    const { gate, calls } = fakeGate()
    gate.launch = launchOf(true, "allowed")
    const { session } = sessionSetup(gate)
    await session.openProject("A")
    await session.connectRemote({ target: "me@host", hostPort: 9000 }, "tok")
    assert.ok(!("pluginTrust" in session.state))
    assert.equal(await session.allowPluginsFor("real:A"), false)
    await assert.rejects(session.reviewPluginTrust(), /operator/)
    assert.deepEqual(calls, ["launch real:A"])
  })

  // Review finding and owner decision 1: the editor's host loads the plugins too, so its flag follows the answer
  test("a review that changes the answer restarts the editor's host with or without the flag", async () => {
    const { gate, calls } = fakeGate()
    gate.launch = launchOf(false, "declined")
    const { session, launches, logs } = sessionSetup(gate)
    await session.openProject("A")
    assert.equal(await session.reviewPluginTrust(), false, "cancelled")
    assert.equal(session.state.pluginTrust?.answer, "declined")
    assert.equal(launches.length, 1, "a cancelled review restarts nothing")

    // Allow: the record now says allowed, and the restart decides from it
    gate.reviewAnswer = launchOf(true, "allowed")
    gate.launch = launchOf(true, "allowed")
    assert.equal(await session.reviewPluginTrust(), true)
    assert.equal(launches.length, 2)
    assert.equal(launches[1].allowPlugins, true)
    assert.deepEqual(session.state.pluginTrust, { plugins: ["x"], answer: "allowed", hostAllowed: true })
    assert.equal(session.state.status, "running")

    // Don't allow: restarted without it, and the state no longer says the host has it
    gate.reviewAnswer = launchOf(false, "declined")
    gate.launch = launchOf(false, "declined")
    assert.equal(await session.reviewPluginTrust(), true)
    assert.equal(launches.length, 3)
    assert.ok(!("allowPlugins" in launches[2]))
    assert.deepEqual(session.state.pluginTrust, { plugins: ["x"], answer: "declined", hostAllowed: false })
    assert.ok(logs.some((l) => l.includes("without --allow-plugins")))

    // The same answer again: nothing to restart
    assert.equal(await session.reviewPluginTrust(), true)
    assert.equal(launches.length, 3)
    assert.deepEqual(calls.filter((c) => c.startsWith("review")).length, 4)
  })

  test("a review with no host running records the answer and starts nothing", async () => {
    const { gate } = fakeGate()
    gate.launch = launchOf(false, "declined")
    const { session, launches } = sessionSetup(gate)
    await session.openProject("A")
    await session.stopHost()
    gate.reviewAnswer = launchOf(true, "allowed")
    assert.equal(await session.reviewPluginTrust(), true)
    assert.equal(launches.length, 1)
    assert.equal(session.state.pluginTrust?.answer, "allowed")
  })

  test("closing the project clears the state; a review then is an error", async () => {
    const { gate } = fakeGate()
    gate.launch = launchOf(true, "allowed")
    const { session } = sessionSetup(gate)
    await session.openProject("A")
    await session.closeProject()
    assert.ok(!("pluginTrust" in session.state))
    await assert.rejects(session.reviewPluginTrust(), /No project is open/)
  })

  test("a game's flag is the gate's answer then, shown in the state; another folder's is never published", async () => {
    const { gate, calls } = fakeGate()
    const { session } = sessionSetup(gate)
    await session.openProject("A")
    assert.ok(!("pluginTrust" in session.state))
    // The project came to list plugins after it was opened
    gate.launch = launchOf(true, "allowed")
    assert.equal(await session.allowPluginsFor("real:A"), true)
    assert.deepEqual(session.state.pluginTrust, { plugins: ["x"], answer: "allowed", hostAllowed: false })
    gate.launch = launchOf(true, "allowed", ["other"])
    assert.equal(await session.allowPluginsFor("real:B"), false, "not the open project")
    assert.deepEqual(session.state.pluginTrust?.plugins, ["x"])
    assert.deepEqual(calls.slice(1), ["launch real:A", "launch real:B"])
  })
})

// ==================== The game ====================

const Project = path.resolve("proj")
const Snapshot = path.join(Project, ".n2", "play", "Main-1a2b3c4d.scene")
const report = (over: Partial<PluginsInfo> = {}): PluginsInfo => ({
  allowed: true,
  gate: "open",
  reason: "",
  plugins: [{ name: "x", loaded: true, version: "1.0" }],
  ...over,
})

function playSetup(options: { capabilities?: string[]; report?: () => Promise<PluginsInfo>; deps?: Partial<PlaySessionDeps> } = {}) {
  const launches: LaunchOptions[] = []
  const states: PlayState[] = []
  let asked = 0
  const session = new PlaySession({
    editor: { isConnected: true, writePlaySnapshot: async () => Snapshot },
    projectPath: () => Project,
    hostPath: () => "N2EditorHost",
    createConnection: () => {
      let connected = false
      const connection = {
        get isConnected() {
          return connected
        },
        connect: async () => {
          connected = true
          return { capabilities: options.capabilities ?? ["plugins"] }
        },
        disconnect: () => (connected = false),
        close: () => (connected = false),
        onClose: () => {},
        getPlayState: async () => ({ state: "Playing", frame: 0, time: 0 }),
        getPlugins: () => {
          asked++
          return options.report ? options.report() : Promise.resolve(report())
        },
      }
      return connection as unknown as PlayConnection
    },
    publish: (s) => states.push(s),
    launch: async (launch) => {
      launches.push(launch)
      return new FakeHost(6000, "t") as unknown as HostProcess
    },
    removeFile: async () => {},
    stopGraceMs: 10,
    requestTimeoutMs: 50,
    ...options.deps,
  })
  return { session, launches, states, asked: () => asked }
}

describe("PlaySession and native plugins", () => {
  test("without a decision the game gets no flag", async () => {
    const t = playSetup()
    await t.session.start()
    assert.ok(!("allowPlugins" in t.launches[0]))
  })

  test("the decision is asked for the project's folder before the child is launched, and the flag follows it", async () => {
    for (const allowed of [true, false]) {
      const order: string[] = []
      const t = playSetup({
        deps: {
          allowPlugins: async (dir) => {
            order.push(`asked ${dir} after ${t.launches.length} launches`)
            return allowed
          },
        },
      })
      await t.session.start()
      assert.deepEqual(order, [`asked ${Project} after 0 launches`])
      assert.equal(t.launches[0].allowPlugins, allowed ? true : undefined)
    }
  })

  test("a decision that fails is no flag, and the game still starts", async () => {
    const t = playSetup({ deps: { allowPlugins: () => Promise.reject(new Error("no")) } })
    await t.session.start()
    assert.ok(!("allowPlugins" in t.launches[0]))
    assert.equal(t.session.state.status, "playing")
  })

  test("a game stopped while the question is on screen launches no child", async () => {
    let answer: (allowed: boolean) => void = () => {}
    const t = playSetup({ deps: { allowPlugins: () => new Promise<boolean>((resolve) => (answer = resolve)) } })
    const starting = t.session.start()
    await new Promise((resolve) => setImmediate(resolve))
    await t.session.stop()
    answer(true)
    await assert.rejects(starting, /Cancelled/)
    assert.equal(t.launches.length, 0)
  })

  test("the game's report is in the play state, and the next start begins without it", async () => {
    let fail = false
    const t = playSetup({ report: async () => (fail ? Promise.reject(new Error("gone")) : report()) })
    await t.session.start()
    assert.deepEqual(t.session.state.plugins, report())
    await t.session.stop()
    fail = true
    await t.session.start()
    assert.equal(t.session.state.status, "playing", "a report that can't be read doesn't end the game")
    assert.ok(!("plugins" in t.session.state))
  })

  test("a host without the capability is not asked; a project that lists none leaves the key out", async () => {
    const old = playSetup({ capabilities: [] })
    await old.session.start()
    assert.equal(old.asked(), 0)
    assert.ok(!("plugins" in old.session.state))
    const none = playSetup({ report: async () => report({ plugins: [] }) })
    await none.session.start()
    assert.ok(!("plugins" in none.session.state))
    const bad = playSetup({ report: async () => report({ plugins: [], listError: "build.plugins: not an array" }) })
    await bad.session.start()
    assert.equal(bad.session.state.plugins?.listError, "build.plugins: not an array")
  })
})
