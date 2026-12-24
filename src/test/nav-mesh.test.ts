// Navigation meshes (protocol 1.49.0): the host's answer checked, the ground projected and outlined, and the overlay that
// reads it for the selected surface.
import { test, describe } from "node:test"
import * as assert from "node:assert/strict"
import { agentClassOf } from "../agent/commands"
import { CommandType } from "../protocol/protocol.generated"
import { MaxNavMeshTriangles, NavMeshGround, checkMaxTriangles, hostHasNavMesh, parseNavMesh } from "../protocol/nav-mesh"
import { DefaultCamera } from "../renderer/viewport-camera"
import { IdentityQuat, mat4Multiply, projectionMatrix, vec3, viewMatrix } from "../renderer/viewport-math"
import { MaxDrawnTriangles, NavMeshOverlay, outlineOf, projectTriangle } from "../renderer/viewport-nav-mesh"
import { EngineCommandArgs } from "../shared/api"
import { entityData, settle } from "./viewport-rig"

/** A square of two triangles on the ground */
const Square = new Float32Array([0, 0, 0, 1, 0, 0, 1, 0, 1, 0, 0, 0, 1, 0, 1, 0, 0, 1])
const info = (triangles: number) => ({ path: "res://a.navmesh", tiles: 1, polygons: 1, triangles })
const bytesOf = (numbers: Float32Array) => new Uint8Array(numbers.buffer.slice(0))

describe("the host's answer", () => {
  test("hostHasNavMesh: 1.49.0 and later", () => {
    for (const [version, has] of [["1.48.9", false], ["1.49.0", true], ["2.0.0", true], ["1.49", false], [undefined, false]] as const) {
      assert.equal(hostHasNavMesh(version), has, String(version))
    }
  })

  test("the triangles are read as numbers, also from the middle of a buffer", () => {
    const shifted = new Uint8Array(Square.byteLength + 5)
    shifted.set(bytesOf(Square), 5)
    const ground = parseNavMesh({ info: info(2), triangles: shifted.subarray(5) })
    assert.deepEqual(ground.triangles, Square)
    assert.equal(ground.info.path, "res://a.navmesh")
    assert.equal(parseNavMesh({ info: info(2), triangles: new Uint8Array(0) }).triangles.length, 0)
  })

  test("what is no mesh is refused", () => {
    assert.throws(() => parseNavMesh({ info: null, triangles: new Uint8Array(0) }), /no valid info/)
    assert.throws(() => parseNavMesh({ info: { ...info(1), polygons: -1 }, triangles: new Uint8Array(0) }), /no valid info/)
    assert.throws(() => parseNavMesh({ info: info(2), triangles: new Uint8Array(35) }), /whole triangles/)
    assert.throws(() => parseNavMesh({ info: info(1), triangles: bytesOf(Square) }), /whole triangles/)
    const bad = Square.slice()
    bad[4] = NaN
    assert.throws(() => parseNavMesh({ info: info(2), triangles: bytesOf(bad) }), /no point/)
    for (const most of [-1, 1.5, MaxNavMeshTriangles + 1, "9"]) assert.throws(() => checkMaxTriangles(most))
    checkMaxTriangles(0)
  })

  test("the page and an agent may send them; a bake is a write", () => {
    assert.deepEqual(EngineCommandArgs.bakeNavMesh, ["string", "string", "string", "bool"])
    assert.deepEqual(EngineCommandArgs.getNavMesh, ["string", "string", "uint32"])
    assert.equal(agentClassOf(CommandType.BakeNavMesh), "write")
    assert.equal(agentClassOf(CommandType.GetNavMesh), "read")
  })
})

describe("drawing the ground", () => {
  test("the outline has the edges of one triangle only", () => {
    const outline = outlineOf(Square)
    assert.equal(outline.length, 4)
    assert.ok(!outline.some(({ a, b }) => a.x !== b.x && a.z !== b.z), "the diagonal is inside")
  })

  test("a triangle is cut where it passes behind the camera", () => {
    const vp = mat4Multiply(projectionMatrix({ ...DefaultCamera, orthographic: false }, 1), viewMatrix(vec3(0, 0, 10), IdentityQuat))
    const project = (...numbers: number[]) => projectTriangle(vp, new Float32Array(numbers), 0, 100, 100)
    const whole = project(-1, 0, 0, 1, 0, 0, 0, 1, 0)
    assert.equal(whole.length, 3)
    assert.ok(Math.abs(whole[2].x - 50) < 1e-3 && whole[2].y < 50)
    assert.equal(project(-1, 0, 20, 1, 0, 20, 0, 1, 20).length, 0)
    const cut = project(-1, 0, 0, 1, 0, 0, 0, 1, 20)
    assert.equal(cut.length, 4)
    assert.ok(cut.every((corner) => Number.isFinite(corner.x) && Number.isFinite(corner.y)))
  })
})

describe("the overlay of the selected surface", () => {
  const surface = (navMesh: string | null) => {
    const entity = entityData("a", { position: vec3(0, 0, 0) })
    entity.entity.components = [{ type: "NavMeshSurface", uuid: "c", values: { navMesh } }]
    return entity
  }
  function overlay() {
    const reads: string[] = []
    let answer: () => Promise<NavMeshGround> = async () => ({ info: info(2), triangles: Square })
    let changes = 0
    const shown = new NavMeshOverlay(
      (entity, component, most) => {
        reads.push(`${entity} ${component} ${most}`)
        return answer()
      },
      () => changes++
    )
    return { shown, reads, changes: () => changes, answer: (next: typeof answer) => (answer = next) }
  }

  test("it is read once, and again after a bake", async () => {
    const { shown, reads, changes } = overlay()
    assert.equal(shown.get("a", surface("f"), "1"), null)
    await settle()
    assert.equal(changes(), 1)
    assert.equal(shown.get("a", surface("f"), "1")!.outline.length, 4)
    assert.deepEqual(reads, [`a c ${MaxDrawnTriangles}`])
    assert.ok(shown.get("a", undefined, "1"), "while the object is read again the ground stays")
    assert.ok(shown.get("a", surface("f"), "2"), "and while the ground is")
    assert.equal(reads.length, 2)
  })

  test("another object, no file and a failure show nothing", async () => {
    const { shown, reads, answer } = overlay()
    shown.get("a", surface("f"), "1")
    await settle()
    assert.equal(shown.get("a", surface(null), "1"), null)
    assert.equal(reads.length, 1)
    shown.get("a", surface("f"), "1")
    await settle()
    assert.equal(shown.get("b", undefined, "1"), null)
    assert.equal(shown.get(null, undefined, "1"), null)
    answer(async () => Promise.reject(new Error("gone")))
    shown.get("a", surface("f"), "1")
    await settle()
    assert.equal(shown.get("a", surface("f"), "1"), null)
    assert.equal(reads.length, 3, "a failed read is not tried in every frame")
  })

  test("an answer that comes after the selection moved on is dropped", async () => {
    const { shown, answer } = overlay()
    let give: (ground: NavMeshGround) => void = () => {}
    answer(() => new Promise((resolve) => (give = resolve)))
    shown.get("a", surface("f"), "1")
    shown.get("b", undefined, "1")
    give({ info: info(2), triangles: Square })
    await settle()
    assert.equal(shown.get("b", undefined, "1"), null)
  })
})
