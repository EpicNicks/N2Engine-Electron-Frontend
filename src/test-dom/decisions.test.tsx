// A script's state machines and behaviour trees in the inspector while a game plays (protocol 1.50.0)
import "./setup"
import { test, describe } from "node:test"
import * as assert from "node:assert/strict"
import { act, cleanup, screen, waitFor, within } from "@testing-library/preact"
import { signal } from "@preact/signals"
import { DecisionsSection } from "../renderer/decisions-section"
import type { ComponentView } from "../renderer/inspector-state"
import type { DecisionInfo } from "../protocol/protocol.generated"
import { renderWithApp } from "./helpers"

const machine = (state: string): DecisionInfo => ({
  kind: "stateMachine",
  field: "mind",
  state,
  seconds: 1.25,
  states: [
    { name: "patrol", active: state === "patrol", go: ["chase", "chase"] },
    {
      name: "chase",
      active: state === "chase",
      inner: {
        kind: "behaviourTree",
        nodes: [
          { type: "sequence", parent: 0, status: "running" },
          { type: "check", name: "SeesPlayer", parent: 1, status: "success" },
          { type: "run", name: "GetClose", parent: 1, status: "running" },
          { type: "run", name: "Hit", parent: 1, status: "idle" },
        ],
      },
    },
  ],
})

function show(options: { version?: string; type?: string; live?: boolean; answer?: () => DecisionInfo[] } = {}) {
  const calls: string[] = []
  const live = signal(options.live ?? true)
  ;(window as unknown as { play: unknown }).play = {
    getDecisions: async (entity: string, component: string) => {
      calls.push(`${entity} ${component}`)
      return (options.answer ?? (() => [machine("patrol")]))()
    },
  }
  const view = { id: "c1", type: options.type ?? "LuaComponent" } as unknown as ComponentView
  renderWithApp(<DecisionsSection view={view} />, {
    store: { serverInfo: signal({ protocolVersion: options.version ?? "1.50.0" }) } as never,
    play: { live, state: signal({ status: "playing", launch: 3 }) } as never,
    inspector: { entityId: signal<string | null>("e1") } as never,
  })
  return { calls, live }
}

const settle = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 20))))

describe("what a script decides with", () => {
  test("the state it is in, where that leads, and then the tree of the next one", async () => {
    let state = "patrol"
    const h = show({ answer: () => [machine(state)] })
    await waitFor(() => assert.ok(screen.getByLabelText("Running now")))
    const section = within(screen.getByLabelText("Running now"))
    assert.match(section.getByText("mind", { exact: false }).textContent!, /mind: patrol 1\.3 s/)
    assert.ok(section.getByText("→ chase"), "each state once")
    assert.equal(section.queryByText("GetClose", { exact: false }), null, "only what is inside the current state")

    state = "chase"
    await waitFor(() => assert.ok(section.getByText("GetClose", { exact: false })))
    const node = (name: string) => within(section.getByText(name, { exact: false })).getByRole("img").getAttribute("aria-label")
    assert.deepEqual(["SeesPlayer", "GetClose", "Hit"].map(node), ["success", "running", "idle"])
    assert.ok(h.calls.length >= 2)
    assert.equal(h.calls[0], "e1 c1")
    cleanup()
  })

  test("it goes when the game ends, and nothing asks any more", async () => {
    const h = show()
    await waitFor(() => assert.ok(screen.getByLabelText("Running now")))
    await act(() => void (h.live.value = false))
    await waitFor(() => assert.equal(screen.queryByLabelText("Running now"), null))
    const asked = h.calls.length
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.equal(h.calls.length, asked)
    cleanup()
  })

  test("nobody is asked without a game, on an older host, and for other components", async () => {
    for (const options of [{ live: false }, { version: "1.49.0" }, { type: "BoxCollider" }]) {
      const h = show(options)
      await settle()
      assert.deepEqual(h.calls, [], JSON.stringify(options))
      cleanup()
    }
  })

  test("nothing is shown for a script without any, and for an object that is gone", async () => {
    const none = show({ answer: () => [] })
    await waitFor(() => assert.ok(none.calls.length > 0))
    await settle()
    assert.equal(screen.queryByLabelText("Running now"), null)
    cleanup()
    const gone = show({
      answer: () => {
        throw new Error("There is no such entity")
      },
    })
    await waitFor(() => assert.ok(gone.calls.length > 0))
    await settle()
    assert.equal(screen.queryByLabelText("Running now"), null)
    cleanup()
  })
})
