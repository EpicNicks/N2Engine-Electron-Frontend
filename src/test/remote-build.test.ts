// Building on a remote host (engine #520, protocol 1.38.0; frontend #98): RemoteBuildRunner follows a build the host runs
// (BuildStart, then GetBuildState polled), and the Build IPC chooses it only for a remote host that has the capability.
// The host is a fake client whose answers the test scripts; the timer is manual, so a poll runs when the test says.
import { test, describe } from "node:test"
import * as assert from "node:assert/strict"
import type { IpcMain } from "electron"
import { RemoteBuildRunner, HostBuildRefused, type RemoteBuildClient } from "../main/remote-build"
import { RemoteBuildReason, registerBuildIpc } from "../main/build-ipc"
import type { N2BuildRunner } from "../main/n2build-runner"
import { RemoteBuildCapability, closedBuildReason, validateBuildInfo } from "../protocol/remote-build"
import type { BuildInfo, BuildState as HostBuildState } from "../protocol/protocol.generated"
import { BuildState, BuildUpdate, Channels, HostState, InitialBuildState, IpcResult } from "../shared/api"

const open = (extra: Partial<BuildInfo> = {}): BuildInfo => ({ allowed: true, gate: "open", reason: "", ok: true, ...extra })
const closed = (gate = "notAllowed", reason = "this host was started without --allow-builds, so it builds nothing"): BuildInfo => ({
  allowed: false,
  gate,
  reason,
  ok: false,
})

function hostState(patch: Partial<HostBuildState> = {}): HostBuildState {
  return { id: 1, status: "running", target: "linux", config: "", startedAtMs: 1, firstSeq: 1, nextSeq: 1, lines: [], ...patch }
}
const lines = (...texts: string[]): HostBuildState["lines"] => texts.map((text, i) => ({ seq: i + 1, text }))

class FakeClient implements RemoteBuildClient {
  calls: string[] = []
  listInfo: BuildInfo = open({ events: [{ type: "targets", targets: [{ name: "linux", displayName: "Linux", hostSystems: ["linux"], buildableHere: true, source: "targets/" }] }] })
  doctorInfo: BuildInfo = open({ events: [{ type: "doctor", target: "linux", displayName: "Linux", ok: true, checks: [] }] })
  startInfo: BuildInfo = open({ state: hostState({ lines: [] }) })
  cancelInfo: BuildInfo = open({ state: hostState() })
  /** The answers to GetBuildState, in order; the last one repeats. An Error is thrown. */
  states: Array<BuildInfo | Error> = []
  asked: number[] = []

  async buildList(): Promise<BuildInfo> {
    this.calls.push("list")
    return this.listInfo
  }
  async buildDoctor(target: string): Promise<BuildInfo> {
    this.calls.push(`doctor ${target}`)
    return this.doctorInfo
  }
  async buildStart(target: string, config: string): Promise<BuildInfo> {
    this.calls.push(`start ${target} [${config}]`)
    return this.startInfo
  }
  async buildCancel(): Promise<BuildInfo> {
    this.calls.push("cancel")
    return this.cancelInfo
  }
  async getBuildState(afterSeq: number): Promise<BuildInfo> {
    this.calls.push("state")
    this.asked.push(afterSeq)
    const next = this.states.length > 1 ? this.states.shift()! : this.states[0]
    if (next instanceof Error) throw next
    return next ?? open({ state: hostState() })
  }
}

/** A runner with a manual timer: tick() runs the scheduled poll and waits for it */
function setup(client = new FakeClient()) {
  const updates: BuildUpdate[] = []
  let scheduled: (() => void) | null = null
  const delays: number[] = []
  const runner = new RemoteBuildRunner(client, {
    onUpdate: (u) => updates.push(u),
    setTimer: (run, ms) => {
      scheduled = run
      delays.push(ms)
      return run
    },
    clearTimer: (t) => {
      if (scheduled === t) scheduled = null
    },
  })
  const tick = async (): Promise<boolean> => {
    const run = scheduled
    if (!run) return false
    scheduled = null
    run()
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve))
    return true
  }
  const events = () => updates.flatMap((u) => u.events)
  return { client, runner, updates, tick, delays, events, isScheduled: () => scheduled !== null }
}

describe("RemoteBuildRunner: the host's targets and doctor", () => {
  test("an open host's targets come from its own n2build", async () => {
    const t = setup()
    const list = await t.runner.list()
    assert.equal(list.location.problem, null)
    assert.deepEqual(list.targets.map((x) => x.name), ["linux"])
  })

  test("a closed host says why in its own words, and lists nothing", async () => {
    const client = new FakeClient()
    client.listInfo = closed()
    const list = await setup(client).runner.list()
    assert.match(list.location.problem ?? "", /started without --allow-builds/)
    assert.deepEqual(list.targets, [])
    // A gate this editor does not know is a closed one
    client.listInfo = closed("someNewGate", "a new reason")
    assert.equal((await setup(client).runner.list()).location.problem, "a new reason")
    // A host that lacks its tools names what to set
    client.listInfo = { ...closed("noTooling", "no Node"), detail: "set N2ENGINE_NODE" }
    assert.equal((await setup(client).runner.list()).location.problem, "no Node: set N2ENGINE_NODE")
  })

  test("a list the host could not make is an error with its words", async () => {
    const client = new FakeClient()
    client.listInfo = open({ ok: false, error: "n2build did not answer in time", events: [] })
    await assert.rejects(() => setup(client).runner.list(), /did not answer in time/)
  })

  test("doctor: the report, a refusal with the host's reason, and a bad target name asks nothing", async () => {
    const client = new FakeClient()
    const t = setup(client)
    assert.equal((await t.runner.doctor("linux")).ok, true)
    client.doctorInfo = closed()
    await assert.rejects(() => t.runner.doctor("linux"), (e) => e instanceof HostBuildRefused && /--allow-builds/.test(e.message))
    await assert.rejects(() => t.runner.doctor("../x"), /lowercase name/)
    assert.deepEqual(client.calls, ["doctor linux", "doctor linux"])
  })
})

describe("RemoteBuildRunner: start", () => {
  test("what the host would not take is refused before anything is sent", async () => {
    const t = setup()
    await assert.rejects(() => t.runner.start({ target: "linux", run: true }), /Build and Run is not available on a remote host/)
    await assert.rejects(() => t.runner.start({ target: "linux", run: false, archive: "zip" }), /archive is not made on a remote host/)
    await assert.rejects(() => t.runner.start({ target: "linux", run: false, config: "fast" }), /debug or release/)
    await assert.rejects(() => t.runner.start({ target: "Lin ux", run: false }), /lowercase name/)
    assert.deepEqual(t.client.calls, [])
    assert.equal(t.runner.state.status, "idle")
  })

  test("only the target and the configuration go to the host", async () => {
    const t = setup()
    await t.runner.start({ target: "linux", run: false, config: "release", openFolder: true })
    assert.equal(t.client.calls[0], "start linux [release]")
    assert.equal(t.runner.state.status, "running")
    // The folder is on the host: nothing for the editor to open
    assert.equal(t.runner.state.request?.openFolder, undefined)
    assert.deepEqual(t.runner.state.request, { target: "linux", run: false, config: "release" })
  })

  test("a closed host, or a host that will not start, rejects with its words and nothing runs", async () => {
    const client = new FakeClient()
    client.startInfo = closed()
    await assert.rejects(() => setup(client).runner.start({ target: "linux", run: false }), /--allow-builds/)
    client.startInfo = open({ ok: false, error: "A build is already running (windows): wait for it or cancel it" })
    const t = setup(client)
    await assert.rejects(() => t.runner.start({ target: "linux", run: false }), /already running \(windows\)/)
    assert.equal(t.runner.state.status, "idle")
    assert.equal(t.isScheduled(), false)
  })

  test("a second start while one runs is refused here", async () => {
    const t = setup()
    await t.runner.start({ target: "linux", run: false })
    await assert.rejects(() => t.runner.start({ target: "web", run: false }), /already running/)
    assert.equal(t.client.calls.filter((c) => c.startsWith("start")).length, 1)
  })
})

describe("RemoteBuildRunner: following the build", () => {
  const step = JSON.stringify({ type: "step", id: "configure", title: "Configuring" })
  const result = JSON.stringify({ type: "result", ok: true, output: "/srv/game/.n2/out/linux-release/Game" })

  test("lines become events in order, a result ends it succeeded, and each poll asks after the last seq", async () => {
    const t = setup()
    await t.runner.start({ target: "linux", run: false })
    t.client.states = [
      open({ state: hostState({ lines: lines(step, "plain compiler text"), nextSeq: 3 }) }),
      open({ state: hostState({ status: "succeeded", exitCode: 0, endedAtMs: 2, firstSeq: 1, nextSeq: 4, lines: [{ seq: 3, text: result }] }) }),
    ]
    assert.equal(await t.tick(), true)
    assert.equal(t.runner.state.status, "running")
    assert.deepEqual(t.runner.state.step, { id: "configure", title: "Configuring" })
    assert.equal(await t.tick(), true)
    assert.equal(t.runner.state.status, "succeeded")
    assert.equal(t.runner.state.result?.output, "/srv/game/.n2/out/linux-release/Game")
    assert.deepEqual(t.client.asked, [0, 2])
    assert.equal(await t.tick(), false, "no more polling after it ended")
    const kinds = t.events().map((e) => e.type)
    assert.deepEqual(kinds, ["step", "log", "result"])
    const log = t.events()[1]
    assert.equal(log.type === "log" && log.text, "plain compiler text")
  })

  test("a build that failed without a result says the exit code the host reported", async () => {
    const t = setup()
    await t.runner.start({ target: "linux", run: false })
    t.client.states = [open({ state: hostState({ status: "failed", exitCode: 3, nextSeq: 2, lines: lines("boom") }) })]
    await t.tick()
    assert.equal(t.runner.state.status, "failed")
    assert.equal(t.runner.state.message, "n2build exited with code 3")
  })

  test("a failed result keeps its error as the message", async () => {
    const t = setup()
    await t.runner.start({ target: "linux", run: false })
    const failed = JSON.stringify({ type: "result", ok: false, error: "CMake failed" })
    t.client.states = [open({ state: hostState({ status: "failed", exitCode: 1, nextSeq: 2, lines: lines(failed) }) })]
    await t.tick()
    assert.equal(t.runner.state.status, "failed")
    assert.equal(t.runner.state.message, "CMake failed")
  })

  test("the lines after the end of the build are all read before it settles", async () => {
    const t = setup()
    await t.runner.start({ target: "linux", run: false })
    t.client.states = [
      // finished, but a page of lines held more: ask again at once
      open({ state: hostState({ status: "succeeded", exitCode: 0, nextSeq: 5, lines: lines("a", "b") }) }),
      open({ state: hostState({ status: "succeeded", exitCode: 0, nextSeq: 5, lines: [{ seq: 3, text: "c" }, { seq: 4, text: result }] }) }),
    ]
    await t.tick()
    assert.equal(t.runner.state.status, "running", "not settled while lines remain")
    assert.equal(t.delays[t.delays.length - 1], 0)
    await t.tick()
    assert.equal(t.runner.state.status, "succeeded")
    assert.deepEqual(t.client.asked, [0, 2])
  })

  test("lines the host dropped are said once", async () => {
    const t = setup()
    await t.runner.start({ target: "linux", run: false })
    t.client.states = [
      open({ state: hostState({ firstSeq: 1, nextSeq: 3, lines: lines("a", "b") }) }),
      open({ state: hostState({ firstSeq: 50, nextSeq: 52, lines: [{ seq: 50, text: "x" }, { seq: 51, text: "y" }] }) }),
    ]
    await t.tick()
    await t.tick()
    const warnings = t.events().filter((e) => e.type === "warning")
    assert.equal(warnings.length, 1)
    assert.equal(warnings[0].type === "warning" && warnings[0].text, "47 lines of the log were dropped by the host")
  })

  test("losing the host is said once, the build stays running, and it goes on when the host answers", async () => {
    const t = setup()
    await t.runner.start({ target: "linux", run: false })
    t.client.states = [new Error("connection closed"), new Error("connection closed"), open({ state: hostState({ status: "succeeded", exitCode: 0, nextSeq: 2, lines: [{ seq: 1, text: result }] }) })]
    await t.tick()
    await t.tick()
    assert.equal(t.runner.state.status, "running")
    assert.equal(t.events().filter((e) => e.type === "warning").length, 1)
    assert.ok(t.delays[t.delays.length - 1] >= 1000, "it asks less often while the host is gone")
    await t.tick()
    assert.equal(t.runner.state.status, "succeeded")
    assert.equal(t.events().filter((e) => e.type === "warning").length, 2, "and says it reached the host again")
  })

  test("a host that closed its gate mid-build ends the build failed with the reason", async () => {
    const t = setup()
    await t.runner.start({ target: "linux", run: false })
    t.client.states = [closed("readOnly", "this host is read-only, so it builds nothing")]
    await t.tick()
    assert.equal(t.runner.state.status, "failed")
    assert.match(t.runner.state.message ?? "", /read-only/)
  })

  test("a host status this editor does not know is a failure, not a hang", async () => {
    const t = setup()
    await t.runner.start({ target: "linux", run: false })
    t.client.states = [open({ state: hostState({ status: "exploded" }) })]
    await t.tick()
    assert.equal(t.runner.state.status, "failed")
  })

  test("cancel asks the host, and the build ends cancelled when the host says so", async () => {
    const t = setup()
    await t.runner.start({ target: "linux", run: false })
    await t.runner.cancel()
    assert.ok(t.client.calls.includes("cancel"))
    t.client.states = [open({ state: hostState({ status: "cancelled", exitCode: 143, nextSeq: 1 }) })]
    await t.tick()
    assert.equal(t.runner.state.status, "cancelled")
    assert.equal(t.runner.state.message, "Cancelled")
  })

  test("cancel with nothing running does not bother the host", async () => {
    const t = setup()
    await t.runner.cancel()
    assert.deepEqual(t.client.calls, [])
  })

  test("a build the host runs that this editor did not start is taken up when the targets are listed", async () => {
    const client = new FakeClient()
    client.states = [open({ state: hostState({ status: "running", target: "web", config: "release", nextSeq: 3, lines: lines("a", "b") }) })]
    const t = setup(client)
    await t.runner.list()
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve))
    assert.equal(t.runner.state.status, "running")
    assert.deepEqual(t.runner.state.request, { target: "web", run: false, config: "release" })
    assert.ok(t.events().some((e) => e.type === "warning" && /already running on the host/.test(e.text)))
    // Its log is read from the start
    assert.equal(t.client.asked[0], 0)
    // A finished build is not adopted
    const done = new FakeClient()
    done.states = [open({ state: hostState({ status: "succeeded" }) })]
    const t2 = setup(done)
    await t2.runner.list()
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve))
    assert.equal(t2.runner.state.status, "idle")
  })

  test("shutdown stops polling and ends nothing on the host", async () => {
    const t = setup()
    await t.runner.start({ target: "linux", run: false })
    t.runner.shutdown()
    assert.equal(t.isScheduled(), false)
    assert.equal(t.client.calls.includes("cancel"), false)
  })
})

describe("the shape check of a build answer", () => {
  test("a good answer passes, a malformed one names the problem", () => {
    assert.equal(validateBuildInfo(open()).ok, true)
    assert.throws(() => validateBuildInfo(null), /must be an object/)
    assert.throws(() => validateBuildInfo({ ...open(), gate: 1 }), /gate and reason/)
    assert.throws(() => validateBuildInfo({ ...open(), state: { id: "x" } }), /id, status/)
    assert.throws(() => validateBuildInfo({ ...open(), state: { ...hostState(), lines: [{ seq: "1", text: "a" }] } }), /lines/)
    assert.throws(() => validateBuildInfo({ ...open(), events: "no" }), /events/)
  })

  test("a closed host's reason carries what to set", () => {
    assert.equal(closedBuildReason(closed()), "this host was started without --allow-builds, so it builds nothing")
    assert.equal(closedBuildReason({ ...closed(), reason: "" }), "this host does not build")
  })
})

// ==================== The Build IPC chooses the host ====================

type Handler = (event: unknown, ...args: unknown[]) => Promise<IpcResult<unknown>>
class FakeIpcMain {
  handlers = new Map<string, Handler>()
  handle(channel: string, handler: Handler): void {
    this.handlers.set(channel, handler)
  }
}

function ipcSetup(options: { mode: "local" | "remote"; supported: boolean }) {
  const ipc = new FakeIpcMain()
  const sender = { mainFrame: { url: "file:///page.html" } }
  const client = new FakeClient()
  const remote = new RemoteBuildRunner(client, { setTimer: () => 0, clearTimer: () => {} })
  const localCalls: string[] = []
  const local = {
    state: InitialBuildState as BuildState,
    start: () => {
      localCalls.push("start")
      return InitialBuildState
    },
    cancel: () => {
      localCalls.push("cancel")
      return InitialBuildState
    },
    list: async () => {
      localCalls.push("list")
      return []
    },
    doctor: async () => {
      localCalls.push("doctor")
      throw new Error("local doctor")
    },
  } as unknown as N2BuildRunner
  const host: HostState = { status: "running", mode: options.mode, launch: 1, projectPath: options.mode === "remote" ? "me@cloud:22" : "/p", message: null }
  const asked: string[] = []
  registerBuildIpc(ipc as unknown as IpcMain, {
    page: { url: "file:///page.html", getEditor: () => sender as never },
    runner: local,
    hostState: () => host,
    locate: () => ({ path: null, source: null, problem: "no n2build here" }),
    plugins: {
      forBuild: async () => {
        asked.push("plugins")
        return { allowPlugins: false }
      },
    },
    remote: { runner: remote, supported: () => options.supported },
  })
  const call = (channel: string, ...args: unknown[]) => ipc.handlers.get(channel)!({ sender, senderFrame: sender.mainFrame }, ...args)
  return { call, client, localCalls, asked, remote }
}

describe("the Build IPC on a remote host", () => {
  test("a remote host with the capability builds on the host: its targets, and no local question", async () => {
    const t = ipcSetup({ mode: "remote", supported: true })
    // The host has built nothing yet (a running one would be taken up when the targets are listed)
    t.client.states = [open({ state: hostState({ status: "idle" }) })]
    const list = await t.call(Channels.buildList)
    assert.equal(list.ok, true)
    if (list.ok) assert.deepEqual((list.value as { targets: Array<{ name: string }> }).targets.map((x) => x.name), ["linux"])
    const started = await t.call(Channels.buildStart, { target: "linux", run: false })
    assert.equal(started.ok, true)
    assert.deepEqual(t.client.calls.filter((c) => c.startsWith("start")), ["start linux []"])
    assert.deepEqual(t.localCalls, [])
    assert.deepEqual(t.asked, [], "the host decides about native plugins, not this editor's trust question")
    const state = await t.call(Channels.buildGetState)
    assert.equal(state.ok && (state.value as BuildState).status, "running")
    const cancelled = await t.call(Channels.buildCancel)
    assert.equal(cancelled.ok, true)
    assert.ok(t.client.calls.includes("cancel"))
  })

  test("the page's Build and Run, and an archive, are refused with the host's limits", async () => {
    const t = ipcSetup({ mode: "remote", supported: true })
    const run = await t.call(Channels.buildStart, { target: "linux", run: true })
    assert.equal(run.ok, false)
    assert.equal(t.client.calls.length, 0)
  })

  test("a remote host without the capability is refused as before", async () => {
    const t = ipcSetup({ mode: "remote", supported: false })
    const started = await t.call(Channels.buildStart, { target: "linux", run: false })
    assert.equal(started.ok, false)
    if (!started.ok) assert.match(started.error, /machine|local|build/i)
    assert.ok(RemoteBuildReason.length > 0)
    assert.equal(t.client.calls.length, 0)
  })

  test("a local host never reaches the remote runner, even when the capability is listed", async () => {
    const t = ipcSetup({ mode: "local", supported: true })
    await t.call(Channels.buildList).catch(() => {})
    assert.equal(t.client.calls.length, 0)
    assert.ok(t.localCalls.includes("list") || t.localCalls.length === 0)
  })

  test("the capability name is the engine's", () => {
    assert.equal(RemoteBuildCapability, "remoteBuild")
  })
})
