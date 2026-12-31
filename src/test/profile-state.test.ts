// The Profiler panel's recordings without a DOM (src/renderer/profile-state.ts): the recording's course, the slow frame that
// pauses the game, files, the table's order and range, the comparison, and the timeline's geometry.
import { test, describe } from "node:test"
import * as assert from "node:assert/strict"
import { signal } from "@preact/signals-core"
import { exampleGame } from "../protocol/profile-example.generated"
import type { ProfileInfo } from "../protocol/protocol.generated"
import { ProfileModel, ProfilerTooOldReason, groupOf, openProfile, visibleScopes, zoomed, type ProfileDeps, type RecordOptions } from "../renderer/profile-state"
import type { JsonObject, ProfileFile } from "../shared/api"

const slow = "res://scripts/Slow.lua"
const example = (slowMs = 4): Uint8Array => (exampleGame as unknown as (options: { slowMs: number }) => Uint8Array)({ slowMs })
const info = (state: string, more: Partial<ProfileInfo> = {}): ProfileInfo => ({ available: true, ok: true, id: 1, state, frames: 0, ...more })
const options: RecordOptions = { frames: 60, slowerThanMs: null, level: "detailed" }

function setup(answers: ProfileInfo[] = [info("recording", { frames: 20 }), info("ready", { frames: 60, endedBy: "frames" })]) {
  const live = signal(true)
  const supported = signal(true)
  const calls: string[] = []
  const asked: JsonObject[] = []
  const state = { bytes: example(), file: null as ProfileFile | null, savedAs: "a.n2prof" as string | null, onWait: (): void => {} }
  const next = (what: string) => async (): Promise<ProfileInfo> => {
    calls.push(what)
    return answers.length > 1 ? answers.shift()! : answers[0]
  }
  const deps: ProfileDeps = {
    live,
    supported,
    start: async (o) => {
      asked.push(o)
      return info("recording")
    },
    stop: next("stop"),
    info: next("info"),
    download: async () => state.bytes,
    pauseGame: async () => void calls.push("pause"),
    save: async (_bytes, name) => {
      calls.push(`save ${name}`)
      return state.savedAs
    },
    open: async () => state.file,
    wait: async () => state.onWait(),
  }
  return { model: new ProfileModel(deps), live, supported, calls, asked, state }
}

describe("a recording", () => {
  test("is polled until it is ready, then read; the slowest frame is chosen and the table names the script", async () => {
    const t = setup()
    await t.model.record(options)
    assert.equal(t.model.error.value, null)
    assert.deepEqual(t.asked, [{ frames: 60, level: "detailed" }])
    assert.deepEqual(t.calls, ["info", "info"])
    assert.equal(t.model.status.value, "idle")
    const open = t.model.open.value!
    assert.equal(open.name, "Recording 1")
    assert.equal(open.capture.frames[t.model.frame.value].number, open.report.worstFrames[0].frame)
    assert.equal(t.model.rows.value[0].source, slow)
    assert.ok(t.model.lanes.value[0].scopes.length > 0)
  })

  test("a slow frame pauses the game; when none came, it says so and does not pause", async () => {
    const t = setup([info("ready", { frames: 31, endedBy: "slowFrame" })])
    await t.model.record({ ...options, slowerThanMs: 20 })
    assert.equal(t.asked[0].slowerThanMs, 20)
    assert.deepEqual(t.calls, ["info", "pause"])
    assert.match(t.model.note.value!, /paused/)
    const u = setup([info("ready", { frames: 60, endedBy: "frames" })])
    await u.model.record({ ...options, slowerThanMs: 20 })
    assert.deepEqual(u.calls, ["info"])
    assert.match(u.model.note.value!, /No frame took longer/)
  })

  test("Stop ends it with the frames it has; with none it says why", async () => {
    const t = setup([info("ready", { frames: 7, endedBy: "asked" })])
    t.state.onWait = () => t.model.stop()
    await t.model.record(options)
    assert.deepEqual(t.calls, ["stop"])
    assert.ok(t.model.open.value)
    const u = setup([info("idle")])
    u.state.onWait = () => u.model.stop()
    await u.model.record(options)
    assert.match(u.model.error.value!, /paused game makes none/)
  })

  test("a game that ends, another's recording and a refusal are errors, and it can record again", async () => {
    const t = setup()
    t.state.onWait = () => (t.live.value = false)
    await t.model.record(options)
    assert.match(t.model.error.value!, /game ended/)
    assert.equal(t.model.status.value, "idle")
    const u = setup([info("recording", { id: 2 })])
    await u.model.record(options)
    assert.match(u.model.error.value!, /Another recording/)
  })

  test("nothing is asked without a game or of an older host", async () => {
    const t = setup()
    t.live.value = false
    assert.match(t.model.blockedReason!, /Press Play/)
    await t.model.record(options)
    t.live.value = true
    t.supported.value = false
    assert.equal(t.model.blockedReason, ProfilerTooOldReason)
    await t.model.record(options)
    assert.equal(t.asked.length, 0)
  })
})

describe("what is shown", () => {
  test("the table sorts, filters and shows one frame", async () => {
    const t = setup()
    await t.model.record(options)
    t.model.sortBy("name")
    const names = t.model.rows.value.map((row) => row.name)
    assert.deepEqual(names, [...names].sort((a, b) => a.localeCompare(b)))
    t.model.sortBy("name")
    assert.deepEqual(t.model.rows.value.map((row) => row.name), names.reverse())
    t.model.filter.value = "slow.lua"
    assert.ok(t.model.rows.value.length > 0 && t.model.rows.value.every((row) => row.source === slow))
    t.model.filter.value = ""
    const sum = (): number => t.model.rows.value.reduce((all, row) => all + row.selfMs, 0)
    const average = sum()
    t.model.oneFrame.value = true
    assert.ok(sum() > average, "the slowest frame is above the average")
    t.model.selectFrame(-5)
    assert.equal(t.model.frame.value, 0)
    t.model.selectFrame(1e6)
    assert.equal(t.model.frame.value, t.model.open.value!.capture.frames.length - 1)
  })

  test("the kept profile is compared with the next recording", async () => {
    const t = setup([info("ready", { frames: 60 })])
    await t.model.record(options)
    t.model.keepAsBefore()
    assert.equal(t.model.comparison.value, null, "nothing to compare with itself")
    t.state.bytes = example(1)
    await t.model.record(options)
    const result = t.model.comparison.value!
    assert.equal(result.scopes[0].source, slow)
    assert.ok(result.frame.significant && result.frame.changeMs < 0)
    t.model.endComparison()
    assert.equal(t.model.comparison.value, null)
  })

  test("files: opened, saved under the name that was picked, and one that is no profile is refused", async () => {
    const t = setup()
    t.state.file = { name: "old.n2prof", bytes: example() }
    await t.model.openFile()
    assert.equal(t.model.open.value!.name, "old.n2prof")
    await t.model.save()
    assert.deepEqual([t.model.open.value!.name, t.model.open.value!.saved], ["a.n2prof", true])
    t.state.savedAs = null
    await t.model.save()
    assert.equal(t.model.open.value!.name, "a.n2prof", "cancelled")
    t.state.file = { name: "x", bytes: new Uint8Array(40) }
    await t.model.openFile()
    assert.match(t.model.error.value!, /not an N2Engine profiler capture/)
    assert.equal(t.model.open.value!.name, "a.n2prof")
  })
})

describe("the timeline's geometry", () => {
  test("only what is in the window and wide enough is drawn", async () => {
    const t = setup()
    t.model.open.value = openProfile("x", example(), true)
    const scope = t.model.lanes.value[0].scopes[0]
    const at = (beginMs: number, totalMs: number) => ({ ...scope, beginMs, totalMs })
    const { shown, tooNarrow } = visibleScopes([at(0, 1), at(2, 1), at(2.5, 0.001), at(9, 5)], { from: 2, to: 4 })
    assert.deepEqual(shown.map((s) => s.beginMs), [2])
    assert.equal(tooNarrow, 1)
  })

  test("zooming keeps the point under the pointer and stays inside the frame", () => {
    assert.deepEqual(zoomed({ from: 0, to: 10 }, 0.5, 10, 2), { from: 1, to: 6 })
    assert.deepEqual(zoomed({ from: 5, to: 10 }, 4, 10), { from: 0, to: 10 })
    assert.ok(zoomed({ from: 0, to: 0.006 }, 0.01, 10).to >= 0.005 - 1e-9)
  })

  test("every category has a colour", () => {
    assert.equal(groupOf("script"), "script")
    assert.equal(groupOf("navigation"), "component")
    assert.equal(groupOf("something newer"), "engine")
  })
})
