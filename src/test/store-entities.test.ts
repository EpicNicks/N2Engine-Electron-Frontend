// The entities of a running scene's store (protocol 1.48.0): the answers checked, the JSON form of a component's value, the
// arguments the page can send, and the Entities panel's state over a fake game.
import { test, describe } from "node:test"
import * as assert from "node:assert/strict"
import { signal } from "@preact/signals-core"
import { CommandType } from "../protocol/protocol.generated"
import {
  checkHandle,
  entityFieldPatch,
  entityFieldValues,
  hostHasStoreEntities,
  parseEntityComponentTypes,
  parseStoreEntities,
  parseStoreEntityList,
  withEntityField,
} from "../protocol/store-entities"
import type { StoreEntityInfo, StoreEntityListInfo } from "../protocol/protocol.generated"
import { EntitiesModel } from "../renderer/entities-state"
import { EngineCommandArgs, PlayCommandArgs } from "../shared/api"
import { agentClassOf } from "../agent/commands"
import { EntityTypes, LookType, VelocityType } from "./store-entity-types"

const listOf = (over: Partial<StoreEntityListInfo> = {}): StoreEntityListInfo => ({
  total: 3,
  matching: 3,
  memoryBytes: 4096,
  open: true,
  sets: [{ components: ["Look", "Velocity"], count: 3 }],
  entities: ["1:1", "2:1", "3:1"],
  systems: [{ name: "Fall", stage: "fixed" }],
  ...over,
})

describe("the answers about entities (protocol 1.48.0)", () => {
  test("hostHasStoreEntities: 1.48.0 and later", () => {
    for (const [version, has] of [["1.47.9", false], ["1.48.0", true], ["2.0.0", true], ["1.48", false], [undefined, false]] as const) {
      assert.equal(hostHasStoreEntities(version), has, String(version))
    }
  })

  test("a handle is slot:generation", () => {
    checkHandle("0:1")
    checkHandle("4294967295:7")
    for (const bad of ["", "1", "1:", ":1", "1:2:3", "a:1", " 1:1", 1, null]) assert.throws(() => checkHandle(bad), /not an entity handle/)
  })

  test("types, lists and entities that are well formed pass, and a malformed one is refused with what is wrong", () => {
    assert.deepEqual(parseEntityComponentTypes(EntityTypes), EntityTypes)
    assert.throws(() => parseEntityComponentTypes({ types: [] }), /types and problems/)
    assert.throws(() => parseEntityComponentTypes({ types: [{ ...LookType, whole: true }], problems: [] }), /Look.* is whole and has 4 fields/)
    assert.throws(() => parseEntityComponentTypes({ types: [{ typeName: "X", fields: [] }], problems: [] }), /whether it is whole/)
    assert.deepEqual(parseStoreEntityList(listOf()), listOf())
    assert.throws(() => parseStoreEntityList(listOf({ total: "3" as never })), /total must be a number/)
    assert.throws(() => parseStoreEntityList(listOf({ sets: [{ components: "Look" as never, count: 1 }] })), /a set must have/)
    assert.throws(() => parseStoreEntityList(listOf({ systems: [{} as never] })), /a system must have/)
    assert.deepEqual(parseStoreEntities([{ entity: "1:1", components: {} }]), [{ entity: "1:1", components: {} }])
    assert.throws(() => parseStoreEntities([{ entity: "1:1", components: [] }]), /its handle and its components/)
  })

  test("the page can send exactly these arguments", () => {
    assert.deepEqual(EngineCommandArgs.getEntityComponentTypes, [])
    assert.deepEqual(PlayCommandArgs.getEntityComponentTypes, [])
    assert.deepEqual(PlayCommandArgs.listStoreEntities, ["stringArray", "uint32"])
    assert.deepEqual(PlayCommandArgs.getStoreEntities, ["stringArray"])
    assert.deepEqual(PlayCommandArgs.setStoreEntityComponent, ["string", "string", "jsonObject"])
  })
})

describe("the value of an entity's component", () => {
  test("true and an empty object are the defaults; what is not named is the default's", () => {
    const defaults = { mesh: "", tint: { r: 1, g: 1, b: 1, a: 1 }, size: 1, target: undefined }
    assert.deepEqual(entityFieldValues(LookType, true), defaults)
    assert.deepEqual(entityFieldValues(LookType, {}), defaults)
    assert.deepEqual(entityFieldValues(LookType, { size: 4, tint: { g: 0 } }), { ...defaults, size: 4, tint: { r: 1, g: 0, b: 1, a: 1 } })
  })

  test("a list of numbers is read by its letters, in a field and as a whole component", () => {
    assert.deepEqual(entityFieldValues(LookType, { tint: [0, 0.5, 1, 0.25] }).tint, { r: 0, g: 0.5, b: 1, a: 0.25 })
    assert.deepEqual(entityFieldValues(VelocityType, [1, 2, 3]), { value: { x: 1, y: 2, z: 3 } })
    assert.deepEqual(entityFieldValues(VelocityType, { y: 9 }), { value: { x: 0, y: 9, z: 0 } })
    assert.deepEqual(entityFieldValues(VelocityType, true), { value: { x: 0, y: 0, z: 0 } })
  })

  test("changing a field keeps what the value names and adds nothing else", () => {
    const [mesh, , size] = LookType.fields
    assert.deepEqual(withEntityField(LookType, true, size, 2), { size: 2 })
    assert.deepEqual(withEntityField(LookType, { mesh: "builtin://cube" }, size, 2), { mesh: "builtin://cube", size: 2 })
    assert.deepEqual(withEntityField(LookType, { mesh: "builtin://cube", size: 2 }, mesh, null), { mesh: "", size: 2 }, "no asset is an empty text")
    assert.deepEqual(withEntityField(VelocityType, [1, 2, 3], VelocityType.fields[0], { x: 5, y: 2, z: 3 }), { x: 5, y: 2, z: 3 })
    assert.deepEqual(entityFieldPatch(LookType, size, 3), { size: 3 }, "a running entity gets the one field")
  })
})

/** A fake game: what it answers can be changed, and every request is logged */
function fakeGame() {
  const calls: Array<[string, ...unknown[]]> = []
  const game = {
    list: listOf(),
    entities: new Map<string, StoreEntityInfo>([["1:1", { entity: "1:1", components: { Velocity: { x: 0, y: 1, z: 0 } } }]]),
    hold: null as Promise<void> | null,
    refuse: null as string | null,
  }
  let tick: (() => void) | null = null
  const running = signal<number | null>(1)
  const supported = signal(true)
  const model = new EntitiesModel({
    play: {
      getEntityComponentTypes: async () => (calls.push(["types"]), EntityTypes),
      listStoreEntities: async (components, most) => {
        calls.push(["list", components, most])
        const answer = game.list
        await game.hold
        return answer
      },
      getStoreEntities: async (entities) => {
        calls.push(["get", entities])
        const answer = entities.flatMap((entity) => game.entities.get(entity) ?? [])
        await game.hold
        return answer
      },
      setStoreEntityComponent: async (entity, component, value) => {
        calls.push(["set", entity, component, value])
        if (game.refuse) throw new Error(game.refuse)
        const now = { entity, components: { ...(game.entities.get(entity)!.components as object), [component]: value } }
        game.entities.set(entity, now)
        return now
      },
    },
    game: running,
    supported,
    every: (callback) => {
      tick = callback
      return () => (tick = null)
    },
  })
  const names = () => calls.splice(0).map(([name]) => name)
  return { model, game, calls, names, running, supported, tick: () => tick?.(), polling: () => tick !== null }
}
const settled = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

describe("the Entities panel's state", () => {
  test("asks nothing without a game or of an older host, and says why", async () => {
    const h = fakeGame()
    h.running.value = null
    h.model.start()
    await settled()
    assert.match(h.model.blockedReason!, /Press Play/)
    h.supported.value = false
    h.tick()
    await settled()
    assert.match(h.model.blockedReason!, /1\.48\.0/)
    assert.deepEqual(h.calls, [])
  })

  test("polls while started: the list each time, the types once, the selected entity's values", async () => {
    const h = fakeGame()
    h.model.start()
    await settled()
    assert.deepEqual(h.calls, [["list", [], 100], ["types"]])
    assert.equal(h.model.list.value!.total, 3)
    h.names()
    h.model.select("1:1")
    await settled()
    assert.deepEqual(h.names(), ["list", "get"])
    assert.deepEqual(h.model.entity.value!.components, { Velocity: { x: 0, y: 1, z: 0 } })
    h.game.entities.delete("1:1")
    h.tick()
    await settled()
    assert.equal(h.model.entity.value, null)
    assert.equal(h.model.gone.value, true)
    h.model.stop()
    assert.equal(h.polling(), false)
  })

  test("one round at a time, and an answer for the filter before is dropped and asked again", async () => {
    const h = fakeGame()
    h.model.start()
    await settled()
    h.names()
    let release!: () => void
    h.game.hold = new Promise((resolve) => (release = resolve))
    h.tick()
    h.tick()
    assert.deepEqual(h.names(), ["list"], "the second tick finds the first one's round under way")
    h.model.setFilter(["Velocity"])
    h.game.list = listOf({ matching: 1 })
    h.game.hold = null
    release()
    await settled()
    assert.deepEqual(h.calls, [["list", ["Velocity"], 100]])
    assert.equal(h.model.list.value!.matching, 1)
  })

  test("a value set in the game is shown at once, and a read that began before it does not bring the old one back", async () => {
    const h = fakeGame()
    h.model.start()
    h.model.select("1:1")
    await settled()
    let release!: () => void
    h.game.hold = new Promise((resolve) => (release = resolve))
    h.tick()
    h.game.hold = null
    await h.model.set("Velocity", { x: 7, y: 1, z: 0 })
    const shown = () => (h.model.entity.value!.components as { Velocity: { x: number } }).Velocity.x
    assert.equal(shown(), 7)
    release()
    await settled()
    assert.equal(shown(), 7)
  })

  test("a refused value says why until the next one is set", async () => {
    const h = fakeGame()
    h.model.start()
    h.model.select("1:1")
    await settled()
    h.game.refuse = "A network session runs the entities"
    await h.model.set("Velocity", { x: 1 })
    assert.match(h.model.refused.value!, /network session/)
    h.tick()
    await settled()
    assert.match(h.model.refused.value!, /network session/, "a poll does not take it away")
    h.game.refuse = null
    await h.model.set("Velocity", { x: 1, y: 0, z: 0 })
    assert.equal(h.model.refused.value, null)
  })

  test("types are read again when an entity has a component that is not known", async () => {
    const h = fakeGame()
    h.model.start()
    await settled()
    h.names()
    h.game.list = listOf({ sets: [{ components: ["Burning"], count: 1 }] })
    h.tick()
    await settled()
    h.tick()
    await settled()
    assert.deepEqual(h.names(), ["list", "list", "types"])
  })

  test("another game starts from nothing", async () => {
    const h = fakeGame()
    h.model.start()
    h.model.select("1:1")
    await settled()
    h.running.value = 2
    h.tick()
    await settled()
    assert.equal(h.model.selected.value, null, "a handle means nothing in another game")
    h.running.value = null
    h.tick()
    assert.equal(h.model.list.value, null)
  })
})

test("an agent in the person's editor can read the types; the entities of a game are not reachable there", () => {
  assert.equal(agentClassOf(CommandType.GetEntityComponentTypes), "read")
  assert.equal(agentClassOf(CommandType.SetStoreEntityComponent), undefined)
})
