// The Bake button of a NavMeshSurface in the inspector (protocol 1.49.0): the host works out where agents can walk, writes a
// .navmesh file and sets the component's field. One undo step; the file stays.
import { useEffect, useState } from "preact/hooks"
import { NavMeshSurfaceType, hostHasNavMesh } from "../protocol/nav-mesh"
import type { NavMeshInfo } from "../protocol/protocol.generated"
import type { ComponentView } from "./inspector-state"
import { useApp } from "./ui"

export function NavMeshSection({ view }: { view: ComponentView }) {
  return view.type === NavMeshSurfaceType ? <NavMeshBody view={view} /> : null
}

function NavMeshBody({ view }: { view: ComponentView }) {
  const { store, scene, inspector } = useApp()
  const supported = hostHasNavMesh(store.serverInfo.value?.protocolVersion)
  const entityId = scene.selectedId.value
  const file = inspector.valuesOf(view).navMesh
  const hasFile = typeof file === "string" && file !== ""
  const [baking, setBaking] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const [info, setInfo] = useState<NavMeshInfo | null>(null)
  // The listing changes when a file does: a bake replaces one in place
  const assets = inspector.assets.value

  useEffect(() => {
    if (!supported || entityId === null || !hasFile) return setInfo(null)
    let stale = false
    window.engine.getNavMesh(entityId, view.id, 0).then(
      (ground) => {
        if (!stale) setInfo(ground.info)
      },
      () => {
        if (!stale) setInfo(null)
      }
    )
    return () => {
      stale = true
    }
  }, [supported, entityId, view.id, file, assets])

  const bake = async () => {
    if (entityId === null) return
    setBaking(true)
    setProblem(null)
    try {
      // A setting that was just typed counts
      await inspector.flush()
      await window.engine.bakeNavMesh(entityId, view.id, "", false)
    } catch (e) {
      setProblem(e instanceof Error ? e.message : String(e))
    } finally {
      setBaking(false)
    }
  }
  const disabled = !supported || baking || inspector.readOnly.value
  return (
    <div class="nav-mesh-section">
      <button
        class="secondary"
        disabled={disabled}
        title={
          supported
            ? "Work out where agents can walk in the scene as it is now, and save that to a file"
            : "The editor host can't bake navigation meshes (it needs protocol 1.49.0)"
        }
        onClick={() => void bake()}
      >
        {baking ? "Baking..." : hasFile ? "Bake again" : "Bake"}
      </button>
      <div class="detail">
        {info !== null && hasFile
          ? `${info.path || "The file"}: ${info.polygons} polygons. It does not follow the scene: bake again after a change.`
          : hasFile
            ? ""
            : "Not baked: the game does it when the scene starts."}
      </div>
      {problem !== null && <div class="field-error">{problem}</div>}
    </div>
  )
}
