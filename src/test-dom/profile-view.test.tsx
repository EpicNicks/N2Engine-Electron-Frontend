// The Profiler panel's recordings in a DOM: recording by the button, the timeline and the table, a scope's way to its script
// and its object, sorting by a column, the comparison, and a panel without a game.
import "./setup"
import { test, describe } from "node:test"
import * as assert from "node:assert/strict"
import { act, render, screen, within } from "@testing-library/preact"
import userEvent from "@testing-library/user-event"
import { signal } from "@preact/signals"
import { exampleFunctions, exampleGame } from "../protocol/profile-example.generated"
import { ProfileModel, openProfile } from "../renderer/profile-state"
import { ProfileView } from "../renderer/profile-view"

const example = (slowMs = 4): Uint8Array => (exampleGame as unknown as (options: { slowMs: number }) => Uint8Array)({ slowMs })
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

function setup(live = true) {
  const state = { bytes: example(), asked: [] as unknown[] }
  const scripts: string[] = []
  const objects: string[] = []
  const ready = { available: true, ok: true, id: 1, state: "ready", frames: 60, endedBy: "frames" }
  const model = new ProfileModel({
    live: signal(live),
    supported: signal(true),
    start: async (options) => (state.asked.push(options), { ...ready, state: "recording" }),
    stop: async () => ready,
    info: async () => ready,
    download: async () => state.bytes,
    pauseGame: async () => {},
    save: async () => null,
    open: async () => null,
    wait: async () => {},
  })
  render(<ProfileView model={model} actions={{ openScript: (path) => scripts.push(path), selectObject: (id) => objects.push(id) > 1 }} />)
  return { model, state, scripts, objects }
}

describe("recordings", () => {
  test("without a game it says to press Play, and an opened file is still shown", async () => {
    const t = setup(false)
    assert.ok(screen.getByText(/Press Play first/))
    assert.equal((screen.getByRole("button", { name: "Record" }) as HTMLButtonElement).disabled, true)
    await act(() => void (t.model.open.value = openProfile("old.n2prof", example(), true)))
    assert.ok(screen.getByText("old.n2prof"))
  })

  test("Record shows the frames, a lane per thread and the slowest script first, which opens", async () => {
    const t = setup()
    const user = userEvent.setup()
    await user.click(screen.getByRole("button", { name: "Record" }))
    await act(settle)
    assert.ok(screen.getByRole("slider", { name: "Frame" }))
    const timeline = screen.getByRole("region", { name: "Timeline" })
    assert.ok(within(timeline).getByText(/No GPU lane/))
    const table = screen.getByRole("table", { name: "Scopes" })
    const first = within(table).getAllByRole("row")[1]
    await user.click(within(first).getByRole("button", { name: "Slow.lua OnUpdate" }))
    assert.deepEqual(t.scripts, ["res://scripts/Slow.lua"])
  })

  test("a scope of the timeline is described when it is chosen, and the arrow keys change the frame", async () => {
    const t = setup()
    const user = userEvent.setup()
    await act(() => void (t.model.open.value = openProfile("x", example(), true)))
    const timeline = screen.getByRole("region", { name: "Timeline" })
    await user.click(within(timeline).getAllByText("Slow.lua OnUpdate")[0])
    assert.match(within(timeline).getByRole("status").textContent!, /of which .* its own/)
    screen.getByRole("slider", { name: "Frame" }).focus()
    await user.keyboard("{ArrowRight}")
    assert.equal(t.model.frame.value, 1)
    assert.equal(within(timeline).queryByRole("status"), null, "another frame: nothing chosen")
  })

  test("with Lua functions, the ones inside a callback are listed with their lines, and open their script", async () => {
    const t = setup()
    const user = userEvent.setup()
    await act(() => void (t.model.open.value = openProfile("x", example(), true)))
    assert.equal(screen.queryByRole("region", { name: "Lua functions" }), null, "a capture without samples says nothing of them")
    t.state.bytes = exampleFunctions() as unknown as Uint8Array
    await user.selectOptions(screen.getByRole("combobox", { name: /Detail/ }), "Lua functions too")
    await user.click(screen.getByRole("button", { name: "Record" }))
    await act(settle)
    assert.equal((t.state.asked[0] as { level: string }).level, "functions")
    const first = within(screen.getByRole("table", { name: "Lua functions" })).getAllByRole("row")[1]
    assert.match(first.textContent!, /near line 20.*75%.*line 21 \(67%\).*Radar\.lua OnUpdate/)
    await user.click(within(first).getByRole("button", { name: "near" }))
    assert.deepEqual(t.scripts, ["res://scripts/Radar.lua"])
  })

  test("a column's heading sorts by it", async () => {
    const t = setup()
    const user = userEvent.setup()
    await act(() => void (t.model.open.value = openProfile("x", example(), true)))
    const table = screen.getByRole("table", { name: "Scopes" })
    await user.click(within(table).getByRole("button", { name: "Calls" }))
    assert.equal(within(table).getByRole("columnheader", { name: /Calls/ }).getAttribute("aria-sort"), "descending")
    const rows = t.model.rows.value
    assert.ok(rows.every((row, i) => i === 0 || rows[i - 1].callsPerFrame >= row.callsPerFrame))
  })

  test("the next recording is compared with the one that was kept", async () => {
    const t = setup()
    const user = userEvent.setup()
    await act(() => void (t.model.open.value = openProfile("first", example(4), true)))
    await user.click(screen.getByRole("button", { name: "Compare the next one with this" }))
    assert.ok(screen.getByText(/record again/))
    t.state.bytes = example(1)
    await user.click(screen.getByRole("button", { name: "Record" }))
    await act(settle)
    const changes = screen.getByRole("table", { name: "Changes" })
    assert.match(within(changes).getAllByRole("row")[2].textContent!, /Slow\.lua OnUpdate.*−/)
  })
})
