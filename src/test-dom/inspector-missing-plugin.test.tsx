import "./setup"
import { test, describe } from "node:test"
import * as assert from "node:assert/strict"
import { act, screen, waitFor } from "@testing-library/preact"
import { signal } from "@preact/signals-core"
import { InspectorState } from "../renderer/inspector-state"
import { InspectorPanel } from "../renderer/inspector-panel"
import type { Selection } from "../renderer/hierarchy-tree"
import { renderWithApp } from "./helpers"

const components = [
  { type: "n2sample.Spinner", values: { uuid: "c1", isActive: true, speed: 90, tint: { r: 1, g: 0, b: 0, a: 1 } } },
  { type: "Unknown", values: { uuid: "c2", isActive: true, speed: 1 } },
]

async function render() {
  const engine = {
    isConnected: () => true,
    getEntity: async (id: string) => ({
      entity: {
        header: { id, parentId: "", index: 0, name: "Alpha", active: true, activeInHierarchy: true, layer: 0, tag: "" },
        transform: undefined,
        components: components.map((c) => ({ type: c.type, values: c.values })),
      },
      worldMatrix: [],
    }),
    getComponentTypes: async () => [],
    getLuaFields: async () => ({ typeName: "LuaComponent", singleton: false, fields: [] }),
    addComponent: async () => ({ componentId: "x", values: {} }),
    removeComponent: async () => {},
    setEntityProperties: async () => {},
    setComponentFields: async () => ({}),
    setLocalTransform: async () => {},
  }
  const inspector = new InspectorState(engine as never, { listAssets: async () => [] }, { confirm: async () => true })
  const selectedId = signal<string | null>(null)
  const selection = signal<Selection>({ ids: new Set(), anchor: null, primary: null })
  renderWithApp(<InspectorPanel />, {
    store: { connected: signal(true), reportError: () => {} } as never,
    scene: { selectedId },
    hierarchy: { selection, deleteSelected: async () => {} } as never,
    inspector,
    extensions: { sectionsFor: () => [] } as never,
  })
  await act(async () => {
    selectedId.value = "e1"
    selection.value = { ids: new Set(["e1"]), anchor: "e1", primary: "e1" }
    await inspector.follow("e1", ["e1"])
    await inspector.loadTypes()
  })
}

describe("the inspector with a missing plugin's component", () => {
  test("lists its saved values read-only and disables its enabled box", async () => {
    await render()
    await waitFor(() => assert.ok(screen.getByText("speed")))
    assert.ok(screen.getByText("90"))
    assert.ok(screen.getByText("r: 1, g: 0, b: 0, a: 1"))
    assert.match(document.querySelector(".missing-plugin")!.textContent!, /no component Spinner from a plugin n2sample/)
    // Nothing in the list takes input
    assert.equal(document.querySelectorAll(".missing-plugin-value input, .missing-plugin-value select").length, 0)
    assert.equal((screen.getByLabelText("n2sample.Spinner enabled") as HTMLInputElement).disabled, true)
    assert.equal((screen.getByRole("button", { name: "Remove n2sample.Spinner" }) as HTMLButtonElement).disabled, false)
  })

  test("any other unknown type is still said to be unregistered", async () => {
    await render()
    await waitFor(() => assert.ok(screen.getByText(/Unknown isn't a registered component type/)))
    assert.equal((screen.getByLabelText("Unknown enabled") as HTMLInputElement).disabled, false)
  })
})
