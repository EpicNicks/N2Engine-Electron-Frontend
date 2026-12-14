import { test, describe } from "node:test"
import * as assert from "node:assert/strict"
import type { PickBackend, PickHit } from "../renderer/viewport-controller"
import { vec3 } from "../renderer/viewport-math"
import { rig, settle } from "./viewport-rig"

// Clicking the same spot again selects the next object under the pointer (PickEntities, protocol 1.47.0, issue #552)

const hitsOf = (ids: string[]): PickHit[] => ids.map((entityId) => ({ entityId, point: vec3(0, 0, 0), normal: null }))

/** A backend whose pickAll answers the ids under the pointer (the same anywhere); pick and pickAll calls are counted */
function cyclingPicking(under: () => string[]) {
  const calls = { pick: 0, pickAll: 0 }
  const backend: PickBackend = {
    pick: async () => {
      calls.pick++
      return under()[0] ?? null
    },
    pickAll: async () => {
      calls.pickAll++
      return hitsOf(under())
    },
    bounds: async () => null,
  }
  return { backend, calls }
}

async function clickAt(r: ReturnType<typeof rig>, x: number, y: number, modifiers = {}): Promise<void> {
  r.controller.pointerDown({ x, y }, false)
  await r.controller.pointerUp({ x, y }, modifiers)
}

function cyclingRig(under: () => string[] = () => ["a", "b", "c"], canPickAll = true) {
  const picking = cyclingPicking(under)
  // canEdit off: no gizmo to take the press, so every press is a click
  const r = rig({ picking: picking.backend, canPickAll: () => canPickAll, selectFollows: true, selection: [], canEdit: false })
  return { r, calls: picking.calls }
}

describe("clicks on one spot cycle through what is under the pointer", () => {
  test("repeated plain clicks walk the list nearest first and wrap round after the last", async () => {
    const { r, calls } = cyclingRig()
    await r.ready()
    for (let i = 0; i < 4; i++) await clickAt(r, 100, 100)
    assert.deepEqual(r.selected, ["a", "b", "c", "a"])
    assert.equal(calls.pickAll, 4)
    assert.equal(calls.pick, 0)
  })

  test("a click within the click slop of the last one goes on; the hint says which of them it is", async () => {
    const { r } = cyclingRig()
    await r.ready()
    await clickAt(r, 100, 100)
    assert.deepEqual(r.controller.pickCycle.value, { entityId: "a", position: 1, count: 3 })
    await clickAt(r, 102, 101)
    assert.deepEqual(r.selected, ["a", "b"])
    assert.deepEqual(r.controller.pickCycle.value, { entityId: "b", position: 2, count: 3 })
  })

  test("a click elsewhere starts again at the nearest", async () => {
    const { r } = cyclingRig()
    await r.ready()
    await clickAt(r, 100, 100)
    await clickAt(r, 100, 100)
    await clickAt(r, 300, 300)
    assert.deepEqual(r.selected, ["a", "b", "a"])
  })

  test("a camera move between the clicks starts again at the nearest, and clears the hint", async () => {
    const { r } = cyclingRig()
    await r.ready()
    await clickAt(r, 100, 100)
    r.controller.orbit(5, 0)
    assert.equal(r.controller.pickCycle.value, null)
    await clickAt(r, 100, 100)
    assert.deepEqual(r.selected, ["a", "a"])
  })

  test("a scene change between the clicks starts again at the nearest", async () => {
    const { r } = cyclingRig()
    await r.ready()
    await clickAt(r, 100, 100)
    r.controller.objectsChanged(["z"], false)
    assert.equal(r.controller.pickCycle.value, null)
    await clickAt(r, 100, 100)
    assert.deepEqual(r.selected, ["a", "a"])
  })

  test("a resize of the view between the clicks starts again at the nearest", async () => {
    const { r } = cyclingRig()
    await r.ready()
    await clickAt(r, 100, 100)
    r.controller.setSize({ width: 640, height: 480 })
    await clickAt(r, 100, 100)
    assert.deepEqual(r.selected, ["a", "a"])
  })

  test("an object selected elsewhere (the hierarchy) that isn't under the pointer: the next click starts at the nearest", async () => {
    const { r } = cyclingRig()
    await r.ready()
    await clickAt(r, 100, 100)
    await clickAt(r, 100, 100)
    r.selection.splice(0, r.selection.length, "elsewhere")
    await clickAt(r, 100, 100)
    assert.deepEqual(r.selected, ["a", "b", "a"])
  })

  test("Ctrl and Shift clicks act on the nearest and don't cycle; the plain click after them starts again", async () => {
    const { r, calls } = cyclingRig()
    await r.ready()
    await clickAt(r, 100, 100)
    await clickAt(r, 100, 100, { toggle: true })
    assert.equal(r.controller.pickCycle.value, null)
    await clickAt(r, 100, 100, { range: true })
    assert.deepEqual(r.selected, ["a", "a", "a"])
    assert.deepEqual(r.modifiers.slice(1), [{ toggle: true }, { range: true }])
    assert.equal(calls.pick, 2) // the modifier clicks ask PickEntity, as before
    r.selection.splice(0, r.selection.length, "a")
    await clickAt(r, 100, 100)
    assert.deepEqual(r.selected.at(-1), "a")
  })

  test("one object under the pointer: every click selects it and there is no hint", async () => {
    const { r } = cyclingRig(() => ["a"])
    await r.ready()
    await clickAt(r, 100, 100)
    await clickAt(r, 100, 100)
    assert.deepEqual(r.selected, ["a", "a"])
    assert.equal(r.controller.pickCycle.value, null)
  })

  test("nothing under the pointer clears the selection and ends the cycle", async () => {
    let under = ["a", "b"]
    const { r } = cyclingRig(() => under)
    await r.ready()
    await clickAt(r, 100, 100)
    under = []
    await clickAt(r, 100, 100)
    assert.deepEqual(r.selected, ["a", null])
    assert.equal(r.controller.pickCycle.value, null)
    under = ["a", "b"]
    await clickAt(r, 100, 100)
    assert.deepEqual(r.selected.at(-1), "a")
  })

  test("an object the host lists twice is cycled through once", async () => {
    const { r } = cyclingRig(() => ["a", "b", "a"])
    await r.ready()
    for (let i = 0; i < 3; i++) await clickAt(r, 100, 100)
    assert.deepEqual(r.selected, ["a", "b", "a"])
  })

  test("a host without PickEntities keeps the nearest-only click (PickEntity)", async () => {
    const { r, calls } = cyclingRig(undefined, false)
    await r.ready()
    await clickAt(r, 100, 100)
    await clickAt(r, 100, 100)
    assert.deepEqual(r.selected, ["a", "a"])
    assert.deepEqual(calls, { pick: 2, pickAll: 0 })
    assert.equal(r.controller.pickCycle.value, null)
  })

  test("a backend without pickAll keeps the nearest-only click", async () => {
    const r = rig({
      picking: { pick: async () => "a", bounds: async () => null },
      canPickAll: () => true,
      selectFollows: true,
      selection: [],
      canEdit: false,
    })
    await r.ready()
    await clickAt(r, 100, 100)
    await clickAt(r, 100, 100)
    assert.deepEqual(r.selected, ["a", "a"])
  })

  test("a press on a gizmo handle never cycles: it is the gizmo's", async () => {
    const { r, calls } = cyclingRig()
    // The object being edited, so the gizmo is drawn
    r.setCanEdit(true)
    r.selection.splice(0, r.selection.length, "a")
    await r.ready()
    const target = r.controller.target.value
    assert.ok(target, "the gizmo has a target")
    // Find a pixel on a handle: scan the frame for one
    let onHandle: { x: number; y: number } | null = null
    for (let y = 0; y < 600 && !onHandle; y += 2) {
      for (let x = 0; x < 800 && !onHandle; x += 2) {
        r.controller.hover({ x, y })
        if (r.controller.hoverHandle.value !== null) onHandle = { x, y }
      }
    }
    assert.ok(onHandle, "a handle is on screen")
    r.controller.hover({ x: 0, y: 0 })
    r.controller.pointerDown(onHandle, false)
    await r.controller.pointerUp(onHandle)
    assert.deepEqual(calls, { pick: 0, pickAll: 0 })
    assert.deepEqual(r.selected, [])
  })

  test("the connection ending ends the cycle", async () => {
    const { r } = cyclingRig()
    await r.ready()
    await clickAt(r, 100, 100)
    r.controller.disconnected()
    assert.equal(r.controller.pickCycle.value, null)
    await r.ready()
    await clickAt(r, 100, 100)
    assert.deepEqual(r.selected, ["a", "a"])
  })
})

describe("the game's UI shown or hidden changes what the host picks and measures (protocol 1.47.0)", () => {
  /** A backend that counts the boxes asked for, and answers none */
  function countingRig() {
    const boundsAsked: string[][] = []
    const backend: PickBackend = {
      pick: async () => "a",
      pickAll: async () => hitsOf(["a", "b"]),
      bounds: async (ids) => {
        boundsAsked.push([...ids])
        return new Map()
      },
    }
    const r = rig({
      picking: backend,
      canPickAll: () => true,
      selectFollows: true,
      selection: [],
      canEdit: false,
      viewOptions: { ui: true },
      marquee: { ids: ["a", "b"], revision: 1 },
    })
    return { r, boundsAsked }
  }

  async function marqueeOnce(r: ReturnType<typeof rig>): Promise<void> {
    const c = r.controller
    c.pointerDown({ x: 10, y: 10 }, false)
    c.pointerMove({ x: 12, y: 12 }, false)
    c.pointerMove({ x: 600, y: 400 }, false)
    await c.pointerUp({ x: 600, y: 400 })
    await settle()
  }

  test("showing it, or changing its size, makes the marquee measure the objects again and reloads the selection's boxes", async () => {
    const { r, boundsAsked } = countingRig()
    await r.ready()
    await marqueeOnce(r)
    const candidatesRead = () => boundsAsked.filter((ids) => ids.length === 2).length
    assert.equal(candidatesRead(), 1)
    await marqueeOnce(r)
    assert.equal(candidatesRead(), 1, "the boxes are cached while nothing changed")

    r.selection.splice(0, r.selection.length, "a")
    const before = boundsAsked.length
    r.controller.setUI(true)
    await settle()
    assert.deepEqual(boundsAsked.slice(before), [["a"]], "the selection's boxes are read again")
    await marqueeOnce(r)
    assert.equal(candidatesRead(), 2)

    r.controller.setUISize({ width: 1280, height: 720 })
    await settle()
    await marqueeOnce(r)
    assert.equal(candidatesRead(), 3)
  })

  test("showing it ends a click cycle", async () => {
    const { r } = countingRig()
    await r.ready()
    await clickAt(r, 100, 100)
    assert.notEqual(r.controller.pickCycle.value, null)
    r.controller.setUI(true)
    await settle()
    assert.equal(r.controller.pickCycle.value, null)
    await clickAt(r, 100, 100)
    assert.deepEqual(r.selected, ["a", "a"])
  })
})
