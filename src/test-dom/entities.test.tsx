// The components of an entity in the editor (protocol 1.48.0): an EntityObject's in the inspector, saved in the scene as
// one JSON value, and a running entity's in the Entities panel.
import "./setup"
import { test, describe } from "node:test"
import * as assert from "node:assert/strict"
import { act, screen, waitFor, within } from "@testing-library/preact"
import userEvent from "@testing-library/user-event"
import { signal } from "@preact/signals"
import { EntitiesView } from "../renderer/entities-panel"
import { EntitiesModel } from "../renderer/entities-state"
import { InspectorPanel } from "../renderer/inspector-panel"
import { InspectorState } from "../renderer/inspector-state"
import type { Selection } from "../renderer/hierarchy-tree"
import type { AssetEntry } from "../shared/api"
import type { ComponentSchema, EntityComponentTypesInfo, StoreEntityListInfo } from "../protocol/protocol.generated"
import { EntityTypes } from "../test/store-entity-types"
import { renderWithApp } from "./helpers"

const entityObject: ComponentSchema = {
  typeName: "EntityObject",
  singleton: true,
  fields: [{ name: "_components", displayName: "Components", kind: "Json", typeName: "json", hidden: false, readOnly: false }],
}
const meshUuid = "aaaaaaaa-0000-0000-0000-000000000001"
const rock = { path: "res://rock.obj", uuid: meshUuid, type: "Mesh", size: 1, modified: 0, subAssets: [] } as unknown as AssetEntry

async function renderInspector(components: unknown, types: () => Promise<EntityComponentTypesInfo> = async () => EntityTypes, readOnly = false) {
  const values: Record<string, unknown> = { uuid: "c1", isActive: true, _components: components }
  const sent: unknown[] = []
  const engine = {
    isConnected: () => true,
    getEntity: async (id: string) => ({
      entity: {
        header: { id, parentId: "", index: 0, name: "Bird", active: true, activeInHierarchy: true, layer: 0, tag: "" },
        transform: undefined,
        components: [{ type: "EntityObject", uuid: "c1", values: structuredClone(values) }],
      },
      worldMatrix: [],
    }),
    getComponentTypes: async () => [entityObject],
    getEntityComponentTypes: types,
    getLuaFields: async () => ({ typeName: "LuaComponent", singleton: false, fields: [] }),
    addComponent: async () => ({ componentId: "x", values: {} }),
    removeComponent: async () => {},
    setEntityProperties: async () => {},
    setComponentFields: async (_entity: string, _component: string, patch: Record<string, unknown>) => {
      sent.push(structuredClone(patch._components))
      return Object.assign(values, patch)
    },
    setLocalTransform: async () => {},
  }
  const inspector = new InspectorState(engine as never, { listAssets: async () => [rock] }, { confirm: async () => true })
  await inspector.loadTypes()
  await inspector.loadAssets()
  await inspector.select("e1")
  if (readOnly) inspector.setReadOnly("Another user edits")
  const selection = signal<Selection>({ ids: new Set(["e1"]), anchor: "e1", primary: "e1" })
  renderWithApp(<InspectorPanel />, {
    store: { connected: signal(true), reportError: () => {} } as never,
    scene: { selectedId: signal<string | null>("e1") },
    hierarchy: { selection, deleteSelected: async () => {} } as never,
    inspector,
    extensions: { sectionsFor: () => [] } as never,
  })
  await waitFor(() => assert.equal(screen.queryByText(/Reading the entity component types/), null))
  return { sent, inspector, user: userEvent.setup() }
}

const group = (name: string) => within(screen.getByRole("group", { name }))

describe("an EntityObject's components in the inspector", () => {
  test("each has its fields, with the defaults for what the scene does not say", async () => {
    await renderInspector({ Look: { mesh: "res://rock.obj", size: 3 }, Velocity: [1, 2, 3] })
    const look = group("Look")
    assert.equal((look.getByDisplayValue("3") as HTMLInputElement).tagName, "INPUT")
    assert.ok(look.getByText(/rock/), "the asset is found by its path")
    for (const shown of ["1", "2", "3"]) assert.ok(group("Velocity").getByDisplayValue(shown))
  })

  test("a changed field sends all the components, with only that field added", async () => {
    const h = await renderInspector({ Look: { size: 3 }, Velocity: true })
    const box = group("Look").getByDisplayValue("3")
    await h.user.clear(box)
    await h.user.type(box, "5{Enter}")
    await act(() => h.inspector.flush())
    assert.deepEqual(h.sent[h.sent.length - 1], { Look: { size: 5 }, Velocity: true })
  })

  test("a component is added with its defaults and removed again", async () => {
    const h = await renderInspector({ Look: { size: 3 } })
    await h.user.click(screen.getByRole("button", { name: /Add entity component/ }))
    await h.user.click(await screen.findByText("Velocity"))
    await act(() => h.inspector.flush())
    assert.deepEqual(h.sent, [{ Look: { size: 3 }, Velocity: true }])
    await h.user.click(screen.getByRole("button", { name: "Remove Look" }))
    await act(() => h.inspector.flush())
    assert.deepEqual(h.sent[1], { Velocity: true })
  })

  test("a component the project does not have shows its value, and its neighbours stay editable", async () => {
    await renderInspector({ Gone: { speed: 4 }, Velocity: true })
    assert.ok(group("Gone").getByText('{"speed":4}'))
    assert.ok(group("Velocity").getAllByDisplayValue("0").length === 3)
  })

  test("a host that can't say the types leaves the JSON box, with the reason", async () => {
    await renderInspector({ Velocity: true }, async () => {
      throw new Error("Unknown command")
    })
    assert.ok(screen.getByText(/can't be read: Unknown command/))
    assert.match((document.querySelector(".entity-components textarea") as HTMLTextAreaElement).value, /"Velocity": true/)
  })

  test("a viewer can't change them", async () => {
    await renderInspector({ Velocity: true }, undefined, true)
    for (const box of group("Velocity").getAllByDisplayValue("0")) assert.equal((box as HTMLInputElement).disabled, true)
    assert.equal((screen.getByRole("button", { name: "Remove Velocity" }) as HTMLButtonElement).disabled, true)
  })
})

describe("the Entities panel", () => {
  const list = (over: Partial<StoreEntityListInfo> = {}): StoreEntityListInfo => ({
    total: 1200, matching: 1200, memoryBytes: 2048, open: true,
    sets: [{ components: ["Look", "Velocity"], count: 1000 }, { components: ["Velocity"], count: 200 }],
    entities: ["1:1", "2:1"],
    systems: [{ name: "Fall", stage: "fixed" }, { name: "Spin", stage: "frame" }],
    ...over,
  })
  async function renderPanel(answer: StoreEntityListInfo = list()) {
    const calls: unknown[][] = []
    const values = { Velocity: { x: 0, y: 4, z: 0 } }
    const model = new EntitiesModel({
      play: {
        getEntityComponentTypes: async () => EntityTypes,
        listStoreEntities: async (components) => (calls.push(["list", components]), answer),
        getStoreEntities: async (entities) => entities.map((entity) => ({ entity, components: structuredClone(values) })),
        setStoreEntityComponent: async (entity, component, value) => {
          calls.push(["set", entity, component, value])
          return { entity, components: { [component]: value } }
        },
      },
      game: signal<number | null>(1),
      supported: signal(true),
      every: () => () => {},
    })
    renderWithApp(<EntitiesView model={model} />, { inspector: { assets: signal({ byPath: () => undefined }) } as never })
    await act(() => model.poll())
    return { model, calls, user: userEvent.setup() }
  }

  test("shows how many entities have which components, the first handles and the systems", async () => {
    const h = await renderPanel()
    assert.ok(screen.getByText(/1,200 entities/))
    assert.ok(screen.getByText("1,000"))
    assert.ok(screen.getByText(/and 1,198 more/))
    assert.ok(screen.getByText(/2 systems/))
    await h.user.click(screen.getByRole("button", { name: "Look, Velocity" }))
    await act(() => h.model.poll())
    assert.deepEqual(h.calls[h.calls.length - 1], ["list", ["Look", "Velocity"]])
    assert.ok(screen.getByText("With Look, Velocity"))
  })

  test("a value typed for the selected entity goes to the running game", async () => {
    const h = await renderPanel()
    await h.user.click(screen.getByRole("button", { name: "2:1" }))
    await act(() => h.model.poll())
    const box = group("Velocity").getByDisplayValue("4")
    await h.user.clear(box)
    await h.user.type(box, "6{Enter}")
    await waitFor(() => assert.deepEqual(h.calls[h.calls.length - 1], ["set", "2:1", "Velocity", { x: 0, y: 6, z: 0 }]))
  })

  test("in a network session the values can be read and not changed", async () => {
    const h = await renderPanel(list({ open: false }))
    await h.user.click(screen.getByRole("button", { name: "1:1" }))
    await act(() => h.model.poll())
    assert.ok(screen.getByText(/A network session runs the entities/))
    assert.equal((group("Velocity").getByDisplayValue("4") as HTMLInputElement).disabled, true)
  })
})
