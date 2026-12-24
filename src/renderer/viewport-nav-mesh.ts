// The ground of the selected NavMeshSurface over the scene view (protocol 1.49.0): filled, with a line around it. Like the
// other overlays it has no depth buffer, so it shows through what stands on it.
import type { EntityDataResponse, Mat4, Vec3 } from "../protocol/protocol.generated"
import { NavMeshGround, NavMeshSurfaceType } from "../protocol/nav-mesh"
import type { Pixel } from "./viewport-math"
import type { WorldLine } from "./viewport-overlays"

/** Drawn at most: a canvas slows down beyond it. The whole ground of a large level is more, and then only a part shows. */
export const MaxDrawnTriangles = 20000
export const NavMeshColor = "#4aa3ff"

/** The edges that one triangle alone has: the outline of the ground */
export function outlineOf(triangles: Float32Array): WorldLine[] {
  const seen = new Map<string, { a: Vec3; b: Vec3; count: number }>()
  const at = (i: number): Vec3 => ({ x: triangles[i], y: triangles[i + 1], z: triangles[i + 2] })
  for (let t = 0; t + 8 < triangles.length; t += 9) {
    for (let k = 0; k < 3; k++) {
      const a = at(t + k * 3)
      const b = at(t + ((k + 1) % 3) * 3)
      const ka = `${a.x},${a.y},${a.z}`
      const kb = `${b.x},${b.y},${b.z}`
      const key = ka < kb ? `${ka}|${kb}` : `${kb}|${ka}`
      const edge = seen.get(key)
      if (edge) edge.count++
      else seen.set(key, { a, b, count: 1 })
    }
  }
  return [...seen.values()].filter((edge) => edge.count === 1).map(({ a, b }) => ({ a, b, color: NavMeshColor, alpha: 0.9 }))
}

/** A triangle on the screen, cut where it passes behind the camera: three or four corners, or none */
export function projectTriangle(m: Mat4, triangles: Float32Array, first: number, width: number, height: number): Pixel[] {
  const corners = [0, 3, 6].map((k) => {
    const x = triangles[first + k]
    const y = triangles[first + k + 1]
    const z = triangles[first + k + 2]
    return [
      m[0] * x + m[4] * y + m[8] * z + m[12],
      m[1] * x + m[5] * y + m[9] * z + m[13],
      m[2] * x + m[6] * y + m[10] * z + m[14],
      m[3] * x + m[7] * y + m[11] * z + m[15],
    ]
  })
  const out: Pixel[] = []
  const add = (c: number[]): void => {
    if (c[3] > 0) out.push({ x: ((c[0] / c[3]) * 0.5 + 0.5) * width, y: (0.5 - (c[1] / c[3]) * 0.5) * height })
  }
  for (let i = 0; i < 3; i++) {
    const a = corners[i]
    const b = corners[(i + 1) % 3]
    const da = a[2] + a[3]
    const db = b[2] + b[3]
    if (da >= 0) add(a)
    if (da >= 0 !== db >= 0) {
      const t = da / (da - db)
      add(a.map((v, k) => v + (b[k] - v) * t))
    }
  }
  return out.length >= 3 ? out : []
}

export interface DrawnGround {
  triangles: Float32Array
  outline: WorldLine[]
}

/** The ground of the surface that is selected, read once for each file, bake and connection */
export class NavMeshOverlay {
  private key = ""
  private entityId = ""
  private generation = 0
  private ground: DrawnGround | null = null

  constructor(
    private readonly read: (entityId: string, componentId: string, maxTriangles: number) => Promise<NavMeshGround>,
    private readonly changed: () => void
  ) {}

  clear(): void {
    this.key = ""
    this.entityId = ""
    this.generation++
    this.ground = null
  }

  /**
   * What to draw now. `entity` is undefined while the selected object is being read, and then the last ground stays;
   * `revision` changes with the project's files, since a bake replaces one in place.
   */
  get(entityId: string | null, entity: EntityDataResponse | undefined, revision: string): DrawnGround | null {
    if (entityId === null || entityId !== this.entityId) {
      this.clear()
      this.entityId = entityId ?? ""
    }
    if (entityId === null || entity === undefined) return this.ground
    const surface = entity.entity.components.find((component) => component.type === NavMeshSurfaceType)
    const file = (surface?.values as { navMesh?: unknown } | undefined)?.navMesh
    if (!surface || typeof file !== "string" || file === "") {
      this.key = ""
      this.generation++
      this.ground = null
      return null
    }
    const key = JSON.stringify([surface.uuid, file, revision])
    if (key !== this.key) {
      this.key = key
      const generation = ++this.generation
      this.read(entityId, surface.uuid, MaxDrawnTriangles).then(
        ({ triangles }) => {
          if (generation !== this.generation) return
          this.ground = triangles.length > 0 ? { triangles, outline: outlineOf(triangles) } : null
          this.changed()
        },
        (e) => {
          // The overlay is a convenience, as the selection's box is
          console.debug("GetNavMesh failed:", e)
          if (generation === this.generation) this.ground = null
        }
      )
    }
    return this.ground
  }
}
