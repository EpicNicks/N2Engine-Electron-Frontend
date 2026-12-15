import type { EntityDataResponse, Quat, Vec3 } from "../protocol/protocol.generated"
import { PickBackend, ViewportController, ViewportDeps } from "../renderer/viewport-controller"
import { IdentityQuat, mat4Compose, vec3 } from "../renderer/viewport-math"
import type { MarqueeOp } from "../renderer/viewport-marquee"
import type { ClickModifiers } from "../renderer/hierarchy-tree"

// A viewport controller over fakes, for the tests of the gizmo's tools (the Node tests and the DOM ones): the host has
// the entities given, and the edit groups and the transforms sent are logged.

export const settle = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve))
}

export interface Entity {
  position: Vec3
  rotation?: Quat
  scale?: Vec3
  parentId?: string
}

export function entityData(id: string, e: Entity): EntityDataResponse {
  const rotation = e.rotation ?? IdentityQuat
  const scale = e.scale ?? vec3(1, 1, 1)
  return {
    entity: {
      header: { id, parentId: e.parentId ?? "", index: 0, name: id === "a" ? "Cube" : id, active: true, activeInHierarchy: true, layer: 0, tag: "" },
      transform: { position: e.position, rotation, scale },
      components: [],
    },
    worldMatrix: mat4Compose(e.position, rotation, scale),
  }
}

/** A controller over fakes: the host has the entities given, the edit groups and the transforms are logged */
export function rig(
  options: {
    entities?: Record<string, Entity>
    selection?: string[]
    sceneKey?: () => string
    canEdit?: boolean
    picking?: PickBackend
    /** The host has PickEntities (protocol 1.47.0): plain clicks cycle when the backend has pickAll */
    canPickAll?: () => boolean
    /** A click's selection becomes the rig's (its primary is what was clicked, or none); default: the selection is fixed */
    selectFollows?: boolean
    /** The host has SetEditorViewOptions (protocol 1.17.0): the wireframe flags it was sent are in `wireframes`; it refuses when `refuse` is set */
    viewOptions?: { refuse?: () => string | null; ui?: boolean }
    /** The marquee's candidates (and the scene revision they were listed at; change it to make the cache old); none: no marquee */
    marquee?: { ids: string[]; revision: number; select?: (ids: readonly string[], op: MarqueeOp) => void }
  } = {}
) {
  const entities = options.entities ?? { a: { position: vec3(1, 2, 3) } }
  const selection = options.selection ?? ["a"]
  const log: string[] = []
  const sets: Array<{ id: string; position: Vec3; rotation: Quat; scale: Vec3 }> = []
  const errors: string[] = []
  const selected: Array<string | null> = []
  /** The modifier keys of each select */
  const modifiers: ClickModifiers[] = []
  /** What each marquee selected, and how */
  const marquees: Array<{ ids: string[]; op: MarqueeOp }> = []
  let frames = 0
  const wireframes: boolean[] = []
  /** Every SetEditorViewOptions, all four fields */
  const viewOptionsSent: Array<{ wireframe: boolean; ui: boolean; uiWidth: number; uiHeight: number }> = []
  let viewOptionsOn = options.viewOptions !== undefined
  let canEdit = options.canEdit ?? true
  const deps: ViewportDeps = {
    engine: {
      isConnected: () => true,
      setEditorCamera: async () => {},
      getEditorCamera: async () => ({
        position: vec3(0, 0, 10),
        rotation: IdentityQuat,
        fovY: 60,
        orthographic: false,
        orthoSize: 5,
        nearPlane: 0.1,
        farPlane: 1000,
        view: new Array(16).fill(0),
        projection: new Array(16).fill(0),
      }),
      getEntity: async (id) => entityData(id, entities[id] ?? { position: vec3(0, 0, 0) }),
      setLocalTransform: async (id, position, rotation, scale) => {
        log.push(`set ${id}`)
        sets.push({ id, position, rotation, scale })
      },
    },
    groups: {
      begin: async (label) => {
        log.push(`begin ${label}`)
        return 1
      },
      end: async () => {
        log.push("end")
      },
    },
    picking: options.picking ?? null,
    onError: (what) => errors.push(what),
    onNote: () => {},
    canEdit: () => canEdit,
    canViewOptions: () => viewOptionsOn,
    canViewUI: () => options.viewOptions?.ui === true,
    sceneKey: options.sceneKey,
    selected: () => selection[0] ?? null,
    moveIds: () => selection,
    selectionIds: () => selection,
    canPickAll: options.canPickAll,
    select: (id, keys) => {
      selected.push(id)
      modifiers.push(keys)
      if (options.selectFollows) selection.splice(0, selection.length, ...(id === null ? [] : [id]))
    },
  }
  if (options.viewOptions) {
    const view = options.viewOptions
    deps.engine.setEditorViewOptions = async (wireframe, ui, uiWidth, uiHeight) => {
      const refusal = view.refuse?.()
      if (refusal) throw new Error(refusal)
      wireframes.push(wireframe)
      viewOptionsSent.push({ wireframe, ui, uiWidth, uiHeight })
    }
  }
  if (options.marquee) {
    const marquee = options.marquee
    deps.marqueeCandidates = () => ({ revision: marquee.revision, ids: marquee.ids })
    deps.selectMany = (ids, op) => {
      marquees.push({ ids: [...ids], op })
      marquee.select?.(ids, op)
    }
  }
  const controller = new ViewportController(deps)
  controller.onFrameNeeded(() => frames++)
  controller.setSize({ width: 800, height: 600 })
  return {
    controller,
    log,
    sets,
    errors,
    selected,
    modifiers,
    /** The rig's selection (with selectFollows, what clicks made it); change it to select elsewhere, as the hierarchy does */
    selection,
    marquees,
    frames: () => frames,
    wireframes,
    viewOptionsSent,
    setViewOptions: (value: boolean) => (viewOptionsOn = value),
    setCanEdit: (value: boolean) => (canEdit = value),
    /** Connects and reads the targets; the gizmo is then where the primary object is */
    async ready() {
      await controller.connected()
      await settle()
    },
  }
}

