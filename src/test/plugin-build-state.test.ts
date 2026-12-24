// The page's side of building native plugins: what is shown and noted, and when the host restarts for the new version.
import { test, describe } from "node:test"
import * as assert from "node:assert/strict"
import { signal } from "@preact/signals-core"
import { BuildDiagnostic, BuildEvent, BuildState, BuildUpdate, HostMode, InitialBuildState, PluginTrustState } from "../shared/api"
import { MaxDiagnostics, MaxPluginLogLines, PluginBuildModel, diagnosticLine } from "../renderer/plugin-build-state"

const error: BuildDiagnostic = { type: "diagnostic", plugin: "ship", severity: "error", file: "plugins/ship/Dice.cs", line: 10, column: 5, code: "CS0246", message: "no such type" }
const warning: BuildDiagnostic = { type: "diagnostic", plugin: "ship", severity: "warning", message: "old" }

function setup() {
  let listener: (update: BuildUpdate) => void = () => {}
  let id = 0
  const t = {
    calls: [] as string[],
    notes: [] as string[],
    errors: [] as string[],
    mode: signal<HostMode>("local"),
    project: signal<string | null>("C:\\P"),
    trust: signal<PluginTrustState | null>({ plugins: ["ship"], answer: "allowed", hostAllowed: true }),
    busy: signal<string | null>(null),
    playing: signal<string | null>(null),
    restarts: true,
    refuse: null as string | null,
    push(status: BuildState["status"], events: BuildEvent[] = [], over: Partial<BuildState> = {}): void {
      listener({ state: { ...InitialBuildState, status, id, ...over }, events })
    },
  }
  const model = new PluginBuildModel({
    api: {
      state: () => InitialBuildState,
      onUpdate: (l) => void (listener = l),
      start: async () => {
        t.calls.push("start")
        if (t.refuse !== null) throw new Error(t.refuse)
        id++
        t.push("running")
        return { ...InitialBuildState, status: "running", id }
      },
      cancel: async () => {
        t.push("cancelled")
        return InitialBuildState
      },
      openSource: async (place) => void t.calls.push(`open ${JSON.stringify(place)}`),
    },
    mode: t.mode,
    projectPath: t.project,
    trust: t.trust,
    busy: t.busy,
    playing: t.playing,
    restartHost: async () => {
      t.calls.push("restart")
      return t.restarts
    },
    showMessages: () => void t.calls.push("show"),
    note: (level, message) => void t.notes.push(`${level}: ${message}`),
    onError: (what, e) => void t.errors.push(`${what}: ${e instanceof Error ? e.message : String(e)}`),
  })
  return { ...t, t, model }
}
const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

describe("building the native plugins from the page", () => {
  test("a build that works restarts the host, once it has ended", async () => {
    const { t, model } = setup()
    const done = model.buildAndReload()
    await tick()
    assert.deepEqual(t.calls, ["start"])
    assert.equal(await model.buildAndReload(), false, "one at a time")
    t.push("succeeded", [warning])
    assert.equal(await done, true)
    assert.deepEqual(t.calls, ["start", "restart"])
    assert.equal(model.pendingRestart.value, false)
    assert.equal(model.summary.value, "Built (1 warning). The editor's host has the new version.")
  })

  test("a mistake is noted and listed with its place, errors first, and the host keeps running", async () => {
    const { t, model } = setup()
    const done = model.buildAndReload()
    await tick()
    t.push("running", [warning, error, { type: "log", stream: "stdout", text: "line" }])
    t.push("failed", [], { message: "The plugin 'ship' failed to build" })
    assert.equal(await done, false)
    assert.deepEqual(t.calls, ["start", "show"])
    assert.deepEqual(model.diagnostics.value, [error, warning])
    assert.equal(diagnosticLine(error), "plugins/ship/Dice.cs(10,5): error CS0246: no such type")
    assert.ok(t.notes.includes(`error: ${diagnosticLine(error)}`) && t.notes.includes("warn: ship: warning: old"))
    assert.equal(model.summary.value, "Not built: 1 error, 1 warning. The version from before stays loaded.")
    model.open(error)
    model.open(warning)
    assert.deepEqual(t.calls.slice(2), ['open {"file":"plugins/ship/Dice.cs","line":10,"column":5}'])
    // The next build starts with nothing of this one
    void model.buildAndReload()
    await tick()
    assert.deepEqual([model.diagnostics.value, model.log.value], [[], []])
  })

  test("while a game runs the new version waits, until any new host has it", async () => {
    const { t, model } = setup()
    t.playing.value = "playing"
    const done = model.buildAndReload()
    await tick()
    t.push("succeeded")
    assert.equal(await done, false)
    assert.deepEqual(t.calls, ["start"])
    assert.equal(model.pendingRestart.value, true)
    assert.match(model.summary.value, /restart it to load the new one/)
    model.hostStarted()
    assert.equal(model.pendingRestart.value, false)
  })

  test("a restart that was cancelled or failed stays on offer", async () => {
    const { t, model } = setup()
    t.restarts = false
    const done = model.buildAndReload()
    await tick()
    t.push("succeeded")
    assert.equal(await done, false)
    assert.equal(model.pendingRestart.value, true)
    t.restarts = true
    assert.equal(await model.reload(), true)
    assert.equal(model.pendingRestart.value, false)
  })

  test("a refusal is an error and starts nothing; a cancelled build restarts nothing", async () => {
    const { t, model } = setup()
    t.refuse = "You didn't allow this project's native plugins"
    assert.equal(await model.buildAndReload(), false)
    assert.deepEqual(t.errors, ["The native plugins weren't built: You didn't allow this project's native plugins"])
    t.refuse = null
    const done = model.buildAndReload()
    await tick()
    model.cancel()
    assert.equal(await done, false)
    assert.ok(!t.calls.includes("restart"))
  })

  test("another project opened during the build: its host is left alone", async () => {
    const { t, model } = setup()
    const done = model.buildAndReload()
    await tick()
    t.project.value = "C:\\Q"
    t.push("succeeded")
    assert.equal(await done, false)
    assert.ok(!t.calls.includes("restart"))
  })

  test("unavailable: a remote project, one without plugins, a list no host takes", async () => {
    const { t, model } = setup()
    assert.equal(model.unavailable.value, null)
    t.mode.value = "remote"
    assert.match(model.unavailable.value ?? "", /built on its host/)
    assert.equal(await model.buildAndReload(), false)
    assert.deepEqual(t.calls, [])
    t.mode.value = "local"
    t.trust.value = null
    assert.match(model.unavailable.value ?? "", /lists no native plugins/)
    t.trust.value = { plugins: [], answer: null, hostAllowed: false, listError: "bad list" }
    assert.equal(model.unavailable.value, "bad list")
  })

  test("a compiler that says very much is cut off", async () => {
    const { t, model } = setup()
    void model.buildAndReload()
    await tick()
    t.push("running", Array.from({ length: MaxDiagnostics + 50 }, () => warning))
    t.push("running", Array.from({ length: MaxPluginLogLines + 50 }, (_, i): BuildEvent => ({ type: "log", stream: "stdout", text: `l${i}` })))
    assert.equal(model.diagnostics.value.length, MaxDiagnostics)
    assert.equal(model.log.value.length, MaxPluginLogLines)
    assert.equal(model.log.value.at(-1), `l${MaxPluginLogLines + 49}`)
  })
})
