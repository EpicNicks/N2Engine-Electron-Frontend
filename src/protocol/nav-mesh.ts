// Navigation meshes (protocol 1.49.0, EpicNicks/N2Engine#563: BakeNavMesh and GetNavMesh): where agents can walk, baked from
// the scene for a NavMeshSurface component into a .navmesh file. The host's answer is checked here.
import type { NavMeshInfo } from "./protocol.generated"

/** The protocol minor that added them */
export const NavMeshMinMinor = 49

/** The most triangles a host answers for one GetNavMesh */
export const MaxNavMeshTriangles = 200000

export const NavMeshSurfaceType = "NavMeshSurface"

/** The ground: nine numbers a triangle, the x, y and z of its corners in the world. info counts the whole mesh. */
export interface NavMeshGround {
  info: NavMeshInfo
  triangles: Float32Array
}

/** Whether a host speaking this protocol version has the commands (never throws) */
export function hostHasNavMesh(protocolVersion: unknown): boolean {
  const match = typeof protocolVersion === "string" ? /^(\d+)\.(\d+)\.(\d+)$/.exec(protocolVersion) : null
  if (!match) return false
  const major = Number(match[1])
  return major > 1 || (major === 1 && Number(match[2]) >= NavMeshMinMinor)
}

/** Throws unless maxTriangles is one a host takes */
export function checkMaxTriangles(maxTriangles: unknown): asserts maxTriangles is number {
  if (typeof maxTriangles !== "number" || !Number.isInteger(maxTriangles) || maxTriangles < 0 || maxTriangles > MaxNavMeshTriangles) {
    throw new Error(`maxTriangles must be a whole number from 0 to ${MaxNavMeshTriangles}, not ${String(maxTriangles)}`)
  }
}

/** GetNavMesh's answer; throws when it is not one */
export function parseNavMesh(answer: { info: unknown; triangles: Uint8Array }): NavMeshGround {
  const info = answer.info as Partial<NavMeshInfo> | null
  const isCount = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 0
  if (typeof info !== "object" || info === null || typeof info.path !== "string" || !isCount(info.tiles) || !isCount(info.polygons) || !isCount(info.triangles)) {
    throw new Error("The host's answer about a navigation mesh has no valid info")
  }
  const bytes = answer.triangles
  if (bytes.byteLength % 36 !== 0 || bytes.byteLength / 36 > info.triangles) throw new Error("The host's navigation mesh is not whole triangles")
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const triangles = new Float32Array(bytes.byteLength / 4)
  for (let i = 0; i < triangles.length; i++) {
    triangles[i] = view.getFloat32(i * 4, true)
    if (!Number.isFinite(triangles[i])) throw new Error("The host's navigation mesh has a corner that is no point")
  }
  return { info: { path: info.path, tiles: info.tiles, polygons: info.polygons, triangles: info.triangles }, triangles }
}
