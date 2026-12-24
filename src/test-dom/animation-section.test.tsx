// The preview of an Animator's clips in the inspector (protocol 1.51.0)
import "./setup"
import { test, describe, afterEach } from "node:test"
import * as assert from "node:assert/strict"
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/preact"
import userEvent from "@testing-library/user-event"
import { signal } from "@preact/signals"
import { AnimationSection } from "../renderer/animation-section"
import type { ComponentView } from "../renderer/inspector-state"
import { renderWithApp } from "./helpers"

afterEach(cleanup)

function show(options: { version?: string; type?: string; clips?: unknown[]; refuse?: string } = {}) {
  const sent: Array<[string, string, string, number]> = []
  const asked: string[] = []
  const live = signal(false)
  const selected = signal<string | null>("e1")
  ;(window as unknown as { engine: unknown }).engine = {
    getAnimations: async (entity: string, component: string) => {
      asked.push(`${entity} ${component}`)
      return { clips: options.clips ?? [{ name: "Walk", duration: 2 }, { name: "Run", duration: 1 }], clip: "", time: 0 }
    },
    previewAnimation: async (entity: string, component: string, clip: string, time: number) => {
      sent.push([entity, component, clip, time])
      if (options.refuse !== undefined && clip !== "") throw new Error(options.refuse)
    },
  }
  const view = { id: "c1", type: options.type ?? "Animator" } as unknown as ComponentView
  const page = renderWithApp(<AnimationSection view={view} />, {
    store: { serverInfo: signal({ protocolVersion: options.version ?? "1.51.0" }) } as never,
    scene: { selectedId: selected } as never,
    play: { live } as never,
    inspector: { valuesOf: () => ({ _clips: ["u1", "u2"] }), assets: signal({}) } as never,
  })
  return { sent, asked, live, selected, page, user: userEvent.setup() }
}

const slider = () => screen.getByRole("slider", { name: "Time" }) as HTMLInputElement
const End = ["", "", "", 0]

describe("the preview of clips", () => {
  test("the slider shows a moment, another clip begins at 0, and Stop ends it", async () => {
    const h = show()
    await waitFor(() => assert.ok(screen.getByText("0.00 / 2.00 s")))
    assert.deepEqual(h.asked, ["e1 c1"])
    assert.equal((screen.getByRole("button", { name: "Stop" }) as HTMLButtonElement).disabled, true)
    assert.deepEqual(h.sent, [], "nothing is shown until it is asked for")

    await act(() => void fireEvent.input(slider(), { target: { value: "0.5" } }))
    assert.deepEqual(h.sent, [["e1", "c1", "Walk", 0.5]])
    assert.ok(screen.getByText("0.50 / 2.00 s"))
    await h.user.selectOptions(screen.getByRole("combobox", { name: "Clip" }), "Run")
    assert.deepEqual(h.sent.at(-1), ["e1", "c1", "Run", 0])

    await h.user.click(screen.getByRole("button", { name: "Stop" }))
    assert.deepEqual(h.sent.at(-1), End)
    h.page.unmount()
    await new Promise((resolve) => setTimeout(resolve, 60))
    assert.equal(h.sent.length, 3, "it is ended once")
  })

  test("Play sends the moments that follow, and Pause holds one", async () => {
    const h = show()
    await h.user.click(await screen.findByRole("button", { name: "Play" }))
    await waitFor(() => assert.ok(h.sent.length >= 3))
    const times = h.sent.map((one) => one[3])
    assert.ok(times[0] > 0 && times[1] > times[0] && times[2] > times[1], times.join(" "))
    await h.user.click(screen.getByRole("button", { name: "Pause" }))
    const count = h.sent.length
    await new Promise((resolve) => setTimeout(resolve, 120))
    assert.ok(h.sent.length <= count + 1)
    assert.notDeepEqual(h.sent.at(-1), End, "it is still shown")
  })

  test("it ends when another object is selected, when a game starts, and with the panel", async () => {
    const h = show()
    await screen.findByRole("slider")
    const scrub = () => act(() => void fireEvent.input(slider(), { target: { value: "1" } }))
    await scrub()
    await act(() => void (h.selected.value = "e2"))
    assert.deepEqual(h.sent.at(-1), End)
    await waitFor(() => assert.deepEqual(h.asked, ["e1 c1", "e2 c1"]))
    await scrub()
    assert.equal(h.sent.at(-1)![0], "e2")
    await act(() => void (h.live.value = true))
    assert.deepEqual(h.sent.at(-1), End)
    assert.equal(screen.queryByRole("slider"), null)
    await act(() => void (h.live.value = false))
    await screen.findByRole("slider")
    await scrub()
    h.page.unmount()
    await waitFor(() => assert.deepEqual(h.sent.at(-1), End))
  })

  test("a refusal is shown and stops a playing preview", async () => {
    const h = show({ refuse: "The Animator has no clip named 'Walk'" })
    await h.user.click(await screen.findByRole("button", { name: "Play" }))
    await waitFor(() => assert.ok(screen.getByText(/no clip named/)))
    await waitFor(() => assert.ok(screen.getByRole("button", { name: "Play" })))
  })

  test("nothing for an older host, an Animator without clips and other components", async () => {
    for (const options of [{ version: "1.50.0" }, { clips: [] }, { type: "BoxCollider" }]) {
      show(options)
      await act(async () => {})
      assert.equal(screen.queryByRole("slider"), null, JSON.stringify(options))
      cleanup()
    }
  })
})
