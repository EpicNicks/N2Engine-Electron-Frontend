import { test, describe } from "node:test"
import * as assert from "node:assert/strict"
import { MaxPickHits, checkMaxHits, hostHasPickAll, parsePickHits } from "../protocol/pick-all"
import { createPickBackend } from "../renderer/viewport-picking"
import type { PickHitInfo } from "../protocol/protocol.generated"
import { vec3 } from "../renderer/viewport-math"

const hit = (entityId: string, distance = 1): PickHitInfo => ({ entityId, point: vec3(0, 0, -distance), distance, normal: vec3(0, 0, 2) })

describe("PickEntities (protocol 1.47.0)", () => {
  test("hostHasPickAll: 1.47.0 and later", () => {
    assert.equal(hostHasPickAll("1.46.9"), false)
    assert.equal(hostHasPickAll("1.47.0"), true)
    assert.equal(hostHasPickAll("1.100.0"), true)
    assert.equal(hostHasPickAll("2.0.0"), true)
    assert.equal(hostHasPickAll("1.47"), false)
    assert.equal(hostHasPickAll(undefined), false)
    assert.equal(hostHasPickAll(147), false)
  })

  test("checkMaxHits takes 1 to 64", () => {
    assert.equal(MaxPickHits, 64)
    checkMaxHits(1)
    checkMaxHits(64)
    for (const bad of [0, 65, -1, 2.5, NaN, Infinity, "4", null]) assert.throws(() => checkMaxHits(bad), /maxHits/)
  })

  test("parsePickHits keeps a well-formed list in order and refuses anything else", () => {
    assert.deepEqual(parsePickHits([hit("a"), hit("b", 2)], 2), [hit("a"), hit("b", 2)])
    assert.deepEqual(parsePickHits([], 1), [])
    assert.throws(() => parsePickHits(null, 4), /not an array/)
    assert.throws(() => parsePickHits([hit("a"), hit("b")], 1), /more than/)
    assert.throws(() => parsePickHits([hit("")], 4), /no entityId/)
    assert.throws(() => parsePickHits([{ ...hit("a"), entityId: 5 }], 4), /no entityId/)
    assert.throws(() => parsePickHits([null], 4), /no entityId/)
    assert.throws(() => parsePickHits([{ ...hit("a"), distance: "1" }], 4), /malformed/)
    assert.throws(() => parsePickHits([{ ...hit("a"), point: { x: 1, y: 2 } }], 4), /malformed/)
    assert.throws(() => parsePickHits([{ ...hit("a"), normal: null }], 4), /malformed/)
  })

  test("the pick backend's pickAll asks for the most hits and keeps the order, points and unit normals", async () => {
    const asked: unknown[][] = []
    const backend = createPickBackend({
      pickEntity: async () => ({ entityId: "", point: vec3(0, 0, 0), distance: 0, normal: vec3(0, 0, 0) }),
      pickEntities: async (...args) => {
        asked.push(args)
        return [hit("near"), hit("far", 3)]
      },
      getEntityBounds: async () => ({ bounds: [] }),
    })
    assert.deepEqual(await backend.pickAll!(10.5, 20, false), [
      { entityId: "near", point: vec3(0, 0, -1), normal: vec3(0, 0, 1) },
      { entityId: "far", point: vec3(0, 0, -3), normal: vec3(0, 0, 1) },
    ])
    assert.deepEqual(asked, [[10.5, 20, false, MaxPickHits]])
  })

  test("a pick backend over an engine API without pickEntities has no pickAll", () => {
    const backend = createPickBackend({
      pickEntity: async () => ({ entityId: "", point: vec3(0, 0, 0), distance: 0, normal: vec3(0, 0, 0) }),
      getEntityBounds: async () => ({ bounds: [] }),
    })
    assert.equal(backend.pickAll, undefined)
  })
})
