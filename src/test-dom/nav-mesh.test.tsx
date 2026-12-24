// The Bake button of a NavMeshSurface in the inspector (protocol 1.49.0)
import "./setup"
import { test, describe } from "node:test"
import * as assert from "node:assert/strict"
import { act, screen, waitFor } from "@testing-library/preact"
import userEvent from "@testing-library/user-event"
import { signal } from "@preact/signals"
import { NavMeshSection } from "../renderer/nav-mesh-section"
import type { ComponentView } from "../renderer/inspector-state"
import { renderWithApp } from "./helpers"

function show(options: { version?: string; readOnly?: boolean; bake?: () => Promise<unknown>; type?: string } = {}) {
  const file = signal<string | null>(null)
  const calls: string[] = []
  ;(window as unknown as { engine: unknown }).engine = {
    bakeNavMesh: async (...args: unknown[]) => {
      calls.push(`bake ${args.join(" ")}`)
      await options.bake?.()
      file.value = "u-1"
    },
    getNavMesh: async (entity: string, component: string, most: number) => {
      calls.push(`get ${entity} ${component} ${most}`)
      return { info: { path: "res://navigation/Main.navmesh", tiles: 1, polygons: 7, triangles: 12 }, triangles: new Float32Array(0) }
    },
  }
  const view = { id: "c1", type: options.type ?? "NavMeshSurface" } as unknown as ComponentView
  renderWithApp(<NavMeshSection view={view} />, {
    store: { serverInfo: signal({ protocolVersion: options.version ?? "1.49.0" }) } as never,
    scene: { selectedId: signal<string | null>("e1") } as never,
    inspector: {
      valuesOf: () => ({ navMesh: file.value }),
      assets: signal({}),
      readOnly: signal(options.readOnly ?? false),
      flush: async () => void calls.push("flush"),
    } as never,
  })
  return { calls, file, user: userEvent.setup() }
}

describe("the Bake button", () => {
  test("sends what was typed first, bakes to the file the surface has, and says what came out", async () => {
    const h = show()
    assert.ok(screen.getByText(/Not baked/))
    await h.user.click(screen.getByRole("button", { name: "Bake" }))
    await waitFor(() => assert.ok(screen.getByText(/Main\.navmesh: 7 polygons/)))
    assert.deepEqual(h.calls, ["flush", "bake e1 c1  false", "get e1 c1 0"])
    assert.ok(screen.getByRole("button", { name: "Bake again" }))
  })

  test("a refusal is shown, and the button works again", async () => {
    const h = show({ bake: async () => Promise.reject(new Error("There is no ground to walk on")) })
    await h.user.click(screen.getByRole("button", { name: "Bake" }))
    await waitFor(() => assert.ok(screen.getByText("There is no ground to walk on")))
    assert.equal((screen.getByRole("button", { name: "Bake" }) as HTMLButtonElement).disabled, false)
  })

  test("it can't be pressed on an older host or a read-only scene, and other components have none", async () => {
    show({ version: "1.48.0" })
    assert.equal((screen.getByRole("button") as HTMLButtonElement).disabled, true)
    await act(() => document.body.replaceChildren())
    show({ readOnly: true })
    assert.equal((screen.getByRole("button") as HTMLButtonElement).disabled, true)
    await act(() => document.body.replaceChildren())
    show({ type: "BoxCollider" })
    assert.equal(screen.queryByRole("button"), null)
  })
})
