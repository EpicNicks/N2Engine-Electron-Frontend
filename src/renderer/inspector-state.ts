// The inspector's state, as signals: the selected object's header and components (GetEntity), the component types
// (GetComponentTypes) and a LuaComponent's script fields (GetLuaFields), the asset index, and the actions the panel
// offers: edit a field, add and remove a component, change the object's own properties. No DOM: it is given the
// page's engine API or a fake, so it is unit tested in Node.
//
// An edit is shown at once. It is kept as a pending patch for a moment (a slider sends many), then sent as one
// SetComponentFields (one request per component at a time); the answer is the component's values as stored, which
// replace what was shown (a clamped number, an enum in its canonical spelling). The engine takes a request all or
// nothing, so a refusal puts back every field of that request and its message is shown under the component. What
// the panel shows is the stored values with the request in flight and the pending patch over them (valuesOf).
import { batch, computed, signal } from "@preact/signals-core"
import type { ComponentSchema, EntityComponentTypesInfo, EntityHeader, LocalTransform, Vec3 } from "../protocol/protocol.generated"
import type { SceneChange } from "../protocol/editor-events"
import { errorCodeOf, errorTextOf } from "../shared/api"
import type { AssetEntry, EngineApi, JsonObject } from "../shared/api"
import { AssetLookup } from "./asset-lookup"
import { ScriptResourceType } from "./drag-types"
import type { EditGroups, GroupHandle } from "./edit-groups"
import { eulerToQuat, quatToEuler, quatsEquivalent, stableEuler, vecEqual } from "./euler"
import { applyPatch, isObject, mergePatch, planRequests } from "./inspector-fields"
import { MultiInspectorState } from "./inspector-multi"
import { PrefabOverridesEngine, PrefabOverridesState } from "./prefab-overrides-state"

type Engine = Pick<
  EngineApi,
  | "isConnected"
  | "getEntity"
  | "getComponentTypes"
  | "addComponent"
  | "removeComponent"
  | "setComponentFields"
  | "getLuaFields"
  | "setEntityProperties"
  | "setLocalTransform"
> &
  // Protocol 1.48.0
  Partial<Pick<EngineApi, "getEntityComponentTypes">> &
  // Protocol 1.33.0 and 1.34.0: a host before them has no prefab overrides to show
  PrefabOverridesEngine
/** Where the asset fields' choices come from: the assets panel's listing (see index.tsx) */
type Project = { listAssets(): Promise<AssetEntry[]> }

/** A component of the inspected object: its UUID, its type, and its values as the host stores them */
export interface ComponentView {
  id: string
  type: string
  values: JsonObject
  /** The values that differ from the prefab (protocol 1.34.0): a key of values, or "scriptData.<field>" */
  overrides?: readonly string[]
  /** The prefab instance added it (1.34.0) */
  prefabAdded?: boolean
}

/** Edits to a component that the host hasn't confirmed: the request in flight, and what was changed since */
export interface Overlay {
  inflight: JsonObject | null
  pending: JsonObject
}

/** The key of the object's own errors (the components' are under their UUIDs) */
export const EntityKey = "entity"

/** The type of the component a script runs in */
export const LuaComponentType = "LuaComponent"

/** How long an edit waits for another before it is sent (a slider's drag, typing in a field) */
export const DefaultDebounceMilliseconds = 250

export interface InspectorOptions {
  /** Whether the user agreed (the page's confirm dialog) */
  confirm(message: string, okLabel: string): Promise<boolean>
  /** A failure nobody is looking at (an edit's answer after the selection moved on) */
  onError?(what: string, error: unknown): void
  debounceMs?: number
  /**
   * Edit groups (protocol 1.6), for the drags that are one undo step (beginGesture, endGesture). Without it a drag is
   * as many steps as the host cuts it into (it merges edits of the same field made within 500 ms).
   */
  groups?: Pick<EditGroups, "begin" | "end">
  /** Undo as the Undo menu does it (EditController.undo): takes back an edit of several objects that stopped at a refusal */
  undo?(): Promise<void>
  /** Whether res:// paths compare without regard to case (Windows and macOS file systems), for a dropped file */
  caseInsensitivePaths?: boolean
  /** Timers, replaceable in tests */
  timers?: { set(callback: () => void, ms: number): unknown; clear(handle: unknown): void }
  /**
   * #381 item 8: asked after a NetworkObject was added. The host's network nudge (GetNetworkSettings, protocol 1.21.0):
   * its hint when it shows (the scene has a NetworkObject and the project's network preset is none), else null; null too
   * when the host can't say (no networkPanel capability). Absent: the inspector never asks.
   */
  networkNudge?(): Promise<string | null>
}

/** The component the host counts for the network nudge (the scene's NetworkObject components) */
export const NetworkNudgeComponent = "NetworkObject"

const messageOf = (e: unknown): string => errorTextOf(e)

const isEmpty = (object: JsonObject): boolean => Object.keys(object).length === 0

export class InspectorState {
  /** The component types the host can create; null until read (and after the connection changes) */
  readonly types = signal<readonly ComponentSchema[] | null>(null)
  /** Why the types couldn't be read (a host before protocol 1.5, say), or null */
  readonly typesProblem = signal<string | null>(null)
  readonly assets = signal<AssetLookup>(new AssetLookup([], false))
  /** The component types of entities (protocol 1.48.0), read when an EntityObject is shown; null until then */
  readonly entityTypes = signal<EntityComponentTypesInfo | null>(null)
  /** Why they couldn't be read (an older host), or null: an EntityObject's components are then edited as JSON */
  readonly entityTypesProblem = signal<string | null>(null)
  private entityTypesReads = 0
  /**
   * The network nudge's hint, shown above the inspector after a NetworkObject was added while the project's network preset
   * is none (InspectorOptions.networkNudge); null when there is nothing to say or the user dismissed it
   */
  readonly networkNudge = signal<string | null>(null)
  /** Dismissed: not shown again until the editor reloads */
  private networkNudgeDismissed = false
  /** Counts the nudge's reads and resets: only the latest read's answer is shown, and none after a reset */
  private networkNudgeReads = 0

  /** Whether the lock is on: the inspector keeps showing the object it was locked to, whatever the selection does */
  readonly locked = signal(false)
  /**
   * The object the inspector holds on to instead of following the selection: while locked, and after unlocking until
   * the selection next changes. Null when it follows the selection.
   */
  readonly pinned = signal<string | null>(null)
  /** The selection as last told (follow), kept while the inspector holds on to an object, for when it lets go */
  private focus: { key: string; primary: string | null; ids: string[] } = { key: "\0", primary: null, ids: [] }

  /** The inspected object's id; null with none */
  readonly entityId = signal<string | null>(null)
  readonly header = signal<EntityHeader | null>(null)
  /** The prefab overrides of the instance the inspected object is in (protocol 1.33.0 and 1.34.0) */
  readonly prefabOverrides: PrefabOverridesState
  readonly components = signal<readonly ComponentView[]>([])
  /** The object's LOCAL transform (GetEntity), as the gizmo writes it; null for an object with none, and while loading */
  readonly transform = signal<LocalTransform | null>(null)
  /**
   * The rotation as Euler angles in degrees (euler.ts): the triple last typed or read while it still means the stored
   * quaternion, so what is shown doesn't jump to another answer for the same rotation. Null with no transform.
   */
  readonly euler = signal<Vec3 | null>(null)
  /** Counts the changes of transform and euler (an edit, its refusal, a read): the boxes show the value again at each */
  readonly transformRev = signal(0)
  /** Several objects selected: their shared fields, edited together (inspector-multi.ts) */
  readonly multi: MultiInspectorState
  /** The object can't be read (it is gone, or the read failed): why */
  readonly loadProblem = signal<string | null>(null)
  readonly loading = signal(false)
  /** A LuaComponent's fields (GetLuaFields), by component; none for one with no script */
  readonly luaSchemas = signal<ReadonlyMap<string, ComponentSchema>>(new Map())
  /** Why a LuaComponent's script fields couldn't be read, by component */
  readonly luaProblems = signal<ReadonlyMap<string, string>>(new Map())
  readonly overlays = signal<ReadonlyMap<string, Overlay>>(new Map())
  /** The last refusal of an edit, by component UUID (or EntityKey), until the next edit of it */
  readonly errors = signal<ReadonlyMap<string, string>>(new Map())
  /** The components that are folded up */
  readonly collapsed = signal<ReadonlySet<string>>(new Set())
  /** Why the inspector can't change anything (a play session is running); null when it can */
  readonly readOnlyReason = signal<string | null>(null)
  readonly readOnly = computed(() => this.readOnlyReason.value !== null)

  /** Counts reads of the object, so a slow answer can't replace a newer one */
  private fetches = 0
  /** Counts the answers to edits of each component: a read that began before one mustn't replace its values */
  private versions = new Map<string, number>()
  /** The script (scriptUUID) each LuaComponent's fields were read for */
  private luaKeys = new Map<string, string>()
  private readonly luaReads = new Map<string, { script: string; promise: Promise<void> }>()
  /** Components being removed: their edits are dropped, and a refusal of one that was on its way isn't news */
  private readonly removing = new Set<string>()
  private readonly timers = new Map<string, unknown>()
  private readonly sending = new Map<string, Promise<void>>()
  /** Counts the object's own property edits, so a read that began before one doesn't undo it */
  private headerEdits = 0
  /** Counts the object's transform edits, and how many are on their way: a read that began before one doesn't undo it */
  private transformEdits = 0
  private transformInflight = 0
  /** Counts the objects inspected, so the answer of an edit of an earlier one doesn't count against this one */
  private transformGen = 0
  /** A drag in progress that is one undo step: the answer to opening its group (its handle, null if refused); null when none */
  private gesture: Promise<GroupHandle | null> | null = null
  /** The end of a drag that is being ended (what is pending is sent, then the group ends); null when none */
  private ending: Promise<void> | null = null
  private typesRead: Promise<void> | null = null
  /** Counts connections that ended, so a read of the types for an earlier one is dropped */
  private typesEpoch = 0
  /** Components other than the inspected one's that were seen, by UUID: what a component reference points at */
  readonly known = signal<ReadonlyMap<string, { type: string; entityId: string }>>(new Map())
  /** The objects whose components were listed for the labels */
  private readonly scanned = new Set<string>()

  private readonly debounceMs: number
  private readonly timer: NonNullable<InspectorOptions["timers"]>

  constructor(
    private readonly engine: Engine,
    private readonly project: Project,
    private readonly options: InspectorOptions
  ) {
    this.debounceMs = options.debounceMs ?? DefaultDebounceMilliseconds
    this.prefabOverrides = new PrefabOverridesState(engine, {
      confirm: (message, okLabel) => options.confirm(message, okLabel),
      changed: () => void this.refresh(),
    })
    this.timer = options.timers ?? {
      set: (callback, ms) => setTimeout(callback, ms),
      clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    }
    this.multi = new MultiInspectorState(this, engine, options)
  }

  // ==================== What is shown ====================

  /** A component's values as the panel shows them: the stored ones, the request in flight and the pending edits over them */
  valuesOf(view: ComponentView): JsonObject {
    const overlay = this.overlays.value.get(view.id)
    if (!overlay) return view.values
    let values = view.values
    if (overlay.inflight) values = applyPatch(values, overlay.inflight)
    return isEmpty(overlay.pending) ? values : applyPatch(values, overlay.pending)
  }

  /** The fields a component is edited through: a LuaComponent's script fields, else its type's; null for an unknown type */
  schemaFor(view: ComponentView): ComponentSchema | null {
    if (view.type === LuaComponentType) {
      const lua = this.luaSchemas.value.get(view.id)
      if (lua) return lua
    }
    return this.types.value?.find((type) => type.typeName === view.type) ?? null
  }

  /** The types of the components the object has, for the Add Component menu's singletons */
  readonly presentTypes = computed(() => new Set(this.components.value.map((component) => component.type)))

  /** A component somewhere in the scene, by UUID, when it has been seen (the inspected object's, or one listed for a picker) */
  componentInfo(uuid: string): { type: string; entityId: string } | undefined {
    const own = this.components.value.find((component) => component.id === uuid)
    return own && this.entityId.value ? { type: own.type, entityId: this.entityId.value } : this.known.value.get(uuid)
  }

  toggleCollapsed(componentId: string): void {
    const next = new Set(this.collapsed.value)
    if (!next.delete(componentId)) next.add(componentId)
    this.collapsed.value = next
  }

  /** Lets go of everything held: the connection changed (another host), or none */
  reset(): void {
    this.cancelTimers()
    // The nudge was about the project and host that are gone
    this.networkNudgeReads++
    this.networkNudge.value = null
    this.gesture = null // its group ended with the connection
    batch(() => {
      this.fetches++
      this.typesRead = null
      this.typesEpoch++
      this.types.value = null
      this.typesProblem.value = null
      this.entityTypesReads++
      this.entityTypes.value = null
      this.entityTypesProblem.value = null
      this.clearEntity()
      this.locked.value = false
      this.pinned.value = null
      this.focus = { key: "\0", primary: null, ids: [] }
      this.known.value = new Map()
      this.scanned.clear()
      this.multi.reset()
    })
  }

  private clearEntity(): void {
    this.fetches++
    this.versions = new Map()
    this.luaKeys = new Map()
    this.luaReads.clear()
    this.transformEdits++
    this.transformGen++
    this.transformInflight = 0
    batch(() => {
      this.entityId.value = null
      this.header.value = null
      this.transform.value = null
      this.euler.value = null
      this.components.value = []
      this.loadProblem.value = null
      this.loading.value = false
      this.luaSchemas.value = new Map()
      this.luaProblems.value = new Map()
      this.overlays.value = new Map()
      this.errors.value = new Map()
    })
  }

  /** Makes the inspector read-only (a play session is running, with the reason to show) or editable again (null) */
  setReadOnly(reason: string | null): void {
    // What was edited a moment ago still goes to the host it was made for
    if (reason !== null) void this.flush()
    this.readOnlyReason.value = reason
  }

  // ==================== Types and assets ====================

  /** Reads the component types once per connection (they don't change while the host runs) */
  loadTypes(): Promise<void> {
    if (this.types.value !== null) return Promise.resolve()
    if (this.typesRead) return this.typesRead
    const epoch = this.typesEpoch
    const read = (async () => {
      try {
        const types = await this.engine.getComponentTypes()
        // Not for a connection that ended while waiting
        if (epoch !== this.typesEpoch) return
        batch(() => {
          this.types.value = types
          this.typesProblem.value = null
        })
      } catch (e) {
        if (epoch !== this.typesEpoch) return
        this.typesProblem.value = messageOf(e)
        console.error("Failed to read the component types:", e)
      } finally {
        if (epoch === this.typesEpoch) this.typesRead = null
      }
    })()
    this.typesRead = read
    return read
  }

  /** Reads the entity component types: when an EntityObject comes to be shown, and again when the project's files change */
  async loadEntityTypes(): Promise<void> {
    const read = ++this.entityTypesReads
    try {
      if (!this.engine.getEntityComponentTypes) throw new Error("This host has no entity component types")
      const types = await this.engine.getEntityComponentTypes()
      if (read !== this.entityTypesReads) return
      batch(() => {
        this.entityTypes.value = types
        this.entityTypesProblem.value = null
      })
    } catch (e) {
      if (read === this.entityTypesReads) this.entityTypesProblem.value = messageOf(e)
    }
  }

  /** Reads the project's asset index (the asset fields' names, and what a dropped file means) */
  async loadAssets(): Promise<void> {
    // A Lua system describes components of its own, and its file may be what changed
    if (this.entityTypes.value !== null) void this.loadEntityTypes()
    try {
      this.assets.value = new AssetLookup(await this.project.listAssets(), this.options.caseInsensitivePaths ?? false)
    } catch (e) {
      console.error("Failed to read the project's assets:", e)
    }
  }

  // ==================== The inspected object ====================

  /**
   * The selection changed (or was first read): the inspector shows the primary object, or the fields the ids share when
   * there are several. Locked, it only notes the selection. After an unlock it is still on the object it was locked to,
   * and the first change of the selection after that lets go and follows it again. The same selection twice is no change.
   */
  follow(primary: string | null, ids: readonly string[]): Promise<void> {
    const key = `${primary ?? ""}|${[...ids].sort().join(",")}`
    if (key === this.focus.key) return Promise.resolve()
    this.focus = { key, primary, ids: [...ids] }
    if (this.locked.value) return Promise.resolve()
    this.pinned.value = null
    return this.showSelection()
  }

  private async showSelection(): Promise<void> {
    const { primary, ids } = this.focus
    const multi = this.multi.select(ids.length > 1 ? ids : [])
    await Promise.all([this.select(primary), multi])
  }

  /**
   * Locks the inspector to the object it shows. False when there is nothing to lock (no object is shown, or several
   * are selected and the shared fields are).
   */
  lock(): boolean {
    const id = this.entityId.value
    if (id === null || this.focus.ids.length > 1) return false
    batch(() => {
      this.pinned.value = id
      this.locked.value = true
    })
    return true
  }

  /** Unlocks: the inspector stays on the object until the selection next changes, then follows it again */
  unlock(): void {
    this.locked.value = false
  }

  /** Lets go of the object (it is gone): the inspector follows the selection again at once */
  private releasePin(): void {
    batch(() => {
      this.locked.value = false
      this.pinned.value = null
    })
    void this.showSelection().catch((e) => this.options.onError?.("Failed to read the object", e))
  }

  /** Inspects another object (or none): what was edited and not yet sent is sent to the object it was edited on first */
  async select(entityId: string | null): Promise<void> {
    if (entityId === this.entityId.value) return
    void this.flush()
    this.cancelTimers()
    this.clearEntity()
    if (entityId === null) return
    this.entityId.value = entityId
    this.loading.value = true
    // Types that couldn't be read are asked for again
    void this.loadTypes()
    await this.refresh()
  }

  /** The scene changed: reads the object again when the change touched it */
  async applyChange(change: SceneChange): Promise<void> {
    // Every object was rebuilt (an undo of a delete, a restored autosave, another scene): what was learned about the
    // other objects' components is for objects that may not be there
    if (change.full) {
      this.known.value = new Map()
      this.scanned.clear()
    }
    void this.multi.applyChange(change)
    const id = this.entityId.value
    if (id === null) return
    if (change.full || change.entityIds.includes(id)) await this.refresh()
  }

  /** Reads the object again (GetEntity), keeping the edits that are still on their way */
  async refresh(): Promise<void> {
    const id = this.entityId.value
    if (id === null) {
      void this.prefabOverrides.load(null)
      return
    }
    if (!this.engine.isConnected()) {
      this.loading.value = false
      return
    }
    const fetch = ++this.fetches
    const seen = new Map(this.versions)
    const headerEdits = this.headerEdits
    const transformEdits = this.transformEdits
    let data
    try {
      data = await this.engine.getEntity(id)
    } catch (e) {
      if (fetch === this.fetches && this.entityId.value === id) {
        batch(() => {
          this.loading.value = false
          // An object that is gone (destroyed, or another scene) leaves nothing to show
          this.loadProblem.value = messageOf(e)
          this.components.value = []
          this.header.value = null
        })
        // The object it was locked to is gone (deleted, its scene closed, an undo took it away): unlock, follow the selection
        if (this.pinned.peek() !== null) this.releasePin()
      }
      return
    }
    if (fetch !== this.fetches || this.entityId.value !== id) return

    const previous = new Map(this.components.value.map((component) => [component.id, component]))
    const views: ComponentView[] = data.entity.components.map((component) => {
      const old = previous.get(component.uuid)
      // An edit of it was answered since this read began: the answer is newer than what was read
      const newer = old !== undefined && (this.versions.get(component.uuid) ?? 0) !== (seen.get(component.uuid) ?? 0)
      return {
        id: component.uuid,
        type: component.type,
        values: newer ? old.values : isObject(component.values) ? component.values : {},
        ...(component.overrides !== undefined ? { overrides: component.overrides } : {}),
        ...(component.prefabAdded === true ? { prefabAdded: true } : {}),
      }
    })
    const ids = new Set(views.map((view) => view.id))
    batch(() => {
      this.loading.value = false
      this.loadProblem.value = null
      if (headerEdits === this.headerEdits) this.header.value = data.entity.header
      // Not while an edit of the transform is on its way (what is shown is the edit), nor over one made during the read
      if (transformEdits === this.transformEdits && this.transformInflight === 0) {
        const local = data.entity.transform ?? null
        this.transform.value = local
        // The triple shown is kept while it still means the stored rotation (no flip, no drift)
        this.euler.value = local ? stableEuler(this.euler.value, local.rotation) : null
        this.transformRev.value++
      }
      this.components.value = views
      // What belonged to a component that is gone goes too
      this.overlays.value = new Map([...this.overlays.value].filter(([key]) => ids.has(key)))
      this.errors.value = new Map([...this.errors.value].filter(([key]) => key === EntityKey || ids.has(key)))
      this.collapsed.value = new Set([...this.collapsed.value].filter((key) => ids.has(key)))
    })
    // The overrides of the prefab instance it is in (1.33.0); an object in none has none
    void this.prefabOverrides.load((data.entity.header.linkDepth ?? 0) > 0 ? id : null)
    await this.syncLua(false)
  }

  /**
   * Reads the script fields of each LuaComponent whose script they weren't read for (all of them with force: a script
   * was edited, which GetLuaFields has to be asked about again). Calls overlap (a read of the object, a script change,
   * an assetsChanged): one read per component and script is shared, and an answer counts whenever the component still
   * runs the script it was asked for.
   */
  private async syncLua(force: boolean): Promise<void> {
    const id = this.entityId.value
    if (id === null) return
    const lua = this.components.value.filter((view) => view.type === LuaComponentType)
    await Promise.all(lua.map((view) => this.syncLuaOne(id, view, force)))
    // Components gone since
    const alive = new Set(this.components.value.map((view) => view.id))
    for (const key of this.luaKeys.keys()) if (!alive.has(key)) this.luaKeys.delete(key)
  }

  private syncLuaOne(entityId: string, view: ComponentView, force: boolean): Promise<void> {
    const script = typeof view.values.scriptUUID === "string" ? view.values.scriptUUID : ""
    if (script === "") {
      this.luaKeys.delete(view.id)
      this.setLua(view.id, null, null)
      return Promise.resolve()
    }
    const running = this.luaReads.get(view.id)
    if (running && running.script === script && !force) return running.promise
    if (!force && this.luaKeys.get(view.id) === script) return Promise.resolve()
    this.luaKeys.set(view.id, script)
    const current = () => this.entityId.value === entityId && this.luaKeys.get(view.id) === script
    const read = { script, promise: Promise.resolve() }
    read.promise = (async () => {
      await Promise.resolve() // so a read that fails at once is still registered before it is dropped
      try {
        const schema = await this.engine.getLuaFields(entityId, view.id)
        if (current()) this.setLua(view.id, schema, null)
      } catch (e) {
        if (current()) {
          this.setLua(view.id, null, messageOf(e))
          // So the next read of the object asks again
          this.luaKeys.delete(view.id)
        }
      } finally {
        if (this.luaReads.get(view.id) === read) this.luaReads.delete(view.id)
      }
    })()
    this.luaReads.set(view.id, read)
    return read.promise
  }

  private setLua(componentId: string, schema: ComponentSchema | null, problem: string | null): void {
    batch(() => {
      const schemas = new Map(this.luaSchemas.value)
      if (schema) schemas.set(componentId, schema)
      else schemas.delete(componentId)
      this.luaSchemas.value = schemas
      const problems = new Map(this.luaProblems.value)
      if (problem) problems.set(componentId, problem)
      else problems.delete(componentId)
      this.luaProblems.value = problems
    })
  }

  /** A script changed (assetsChanged): asks again what its LuaComponents' fields are */
  async refreshLuaFields(): Promise<void> {
    await this.syncLua(true)
  }

  // ==================== Editing a component ====================

  /**
   * A drag of a slider starts: every edit until endGesture is one undo step named label. The edits wait for the group
   * to be open (the host numbers them after it). A second begin while one is in progress does nothing. Resolves
   * whether a gesture started, so the caller listens for its end only then.
   */
  beginGesture(label: string): boolean {
    if (!this.options.groups || this.gesture) return false
    this.gesture = this.options.groups.begin(label)
    return true
  }

  /** Resolves when a drag that is being ended has sent what it held and ended its group (Undo waits for it) */
  get gestureEnded(): Promise<void> {
    return this.ending ?? Promise.resolve()
  }

  /**
   * The drag ended (pointer up, cancelled, or the window lost the focus): sends what is pending, so the last value is
   * in the step, and ends the group. Does nothing when no gesture is in progress, so it can be called for every
   * way a drag can end.
   */
  endGesture(): Promise<void> {
    const gesture = this.gesture
    if (!gesture) return this.gestureEnded
    const ending = (async () => {
      try {
        await this.flush()
      } finally {
        if (this.gesture === gesture) this.gesture = null
        // By handle: a group that Undo closed meanwhile (a drag still in progress) is not ended twice
        await this.options.groups?.end(await gesture)
      }
    })()
    this.ending = ending
    void ending.then(
      () => this.clearEnding(ending),
      () => this.clearEnding(ending)
    )
    return ending
  }

  private clearEnding(ending: Promise<void>): void {
    if (this.ending === ending) this.ending = null
  }

  private requireEditable(): void {
    const reason = this.readOnlyReason.value
    if (reason !== null) throw new Error(`The inspector is read-only: ${reason}`)
  }

  private setOverlay(componentId: string, overlay: Overlay | null): void {
    const next = new Map(this.overlays.value)
    if (overlay === null || (overlay.inflight === null && isEmpty(overlay.pending))) next.delete(componentId)
    else next.set(componentId, overlay)
    this.overlays.value = next
  }

  private setError(key: string, message: string | null): void {
    if ((message === null) === !this.errors.value.has(key)) return
    const next = new Map(this.errors.value)
    if (message === null) next.delete(key)
    else next.set(key, message)
    this.errors.value = next
  }

  /**
   * Edits fields of a component: patch is a partial of its values (see fieldPatch). It is shown at once, and sent
   * after the debounce delay (at once with immediate), merged with the edits made meanwhile. Throws when the inspector
   * is read-only. A refusal by the host isn't thrown: it is in errors, and the fields are put back.
   */
  edit(componentId: string, patch: JsonObject, options: { immediate?: boolean } = {}): void {
    this.requireEditable()
    if (!this.components.value.some((view) => view.id === componentId)) return
    batch(() => {
      const overlay = this.overlays.value.get(componentId) ?? { inflight: null, pending: {} }
      this.setOverlay(componentId, { inflight: overlay.inflight, pending: mergePatch(overlay.pending, patch) })
      this.setError(componentId, null)
    })
    this.cancelTimer(componentId)
    if (options.immediate) void this.send(componentId)
    else this.timers.set(componentId, this.timer.set(() => void this.send(componentId), this.debounceMs))
  }

  /** Sends everything pending, and resolves when it and what was already on its way has been answered */
  async flush(): Promise<void> {
    for (const [componentId, overlay] of this.overlays.value) {
      if (!isEmpty(overlay.pending)) {
        this.cancelTimer(componentId)
        void this.send(componentId)
      }
    }
    // An answer can leave more pending (edits made while it was on its way): send() drains those too
    while (this.sending.size > 0) await Promise.all([...this.sending.values()])
    // A multi-edit drag still in the panel's pause is sent now; Undo and Save wait for it and for the running ones
    this.multi.sendPending()
    await this.multi.settled
  }

  private cancelTimer(componentId: string): void {
    const handle = this.timers.get(componentId)
    if (handle !== undefined) {
      this.timer.clear(handle)
      this.timers.delete(componentId)
    }
  }

  private cancelTimers(): void {
    for (const handle of this.timers.values()) this.timer.clear(handle)
    this.timers.clear()
  }

  /** One request at a time per component: edits made while one is on its way wait, and go as the next */
  private send(componentId: string): Promise<void> {
    this.timers.delete(componentId)
    const running = this.sending.get(componentId)
    if (running) return running
    const run = this.drain(componentId)
      .catch((e) => this.options.onError?.("Failed to set the component's fields", e))
      .finally(() => this.sending.delete(componentId))
    this.sending.set(componentId, run)
    return run
  }

  private async drain(componentId: string): Promise<void> {
    // A drag's group is opened before its first edit is sent
    if (this.gesture) await this.gesture
    for (;;) {
      const entityId = this.entityId.value
      const overlay = this.overlays.value.get(componentId)
      const view = this.components.value.find((component) => component.id === componentId)
      if (entityId === null || !view || !overlay || isEmpty(overlay.pending)) return

      const plan = planRequests(view.values, overlay.pending)
      if (plan.requests.length === 0) {
        // Set back to what it was: nothing to send
        this.setOverlay(componentId, { inflight: null, pending: {} })
        return
      }
      this.setOverlay(componentId, { inflight: null, pending: {} })
      for (const request of plan.requests) {
        if (!(await this.sendOne(entityId, componentId, request))) break
      }
    }
  }

  /** Sends one request; true when the host took it */
  private async sendOne(entityId: string, componentId: string, request: JsonObject): Promise<boolean> {
    const pending = this.overlays.value.get(componentId)?.pending ?? {}
    this.setOverlay(componentId, { inflight: request, pending })
    let stored: unknown
    try {
      stored = await this.engine.setComponentFields(entityId, componentId, request)
    } catch (e) {
      if (this.removing.has(componentId)) return false
      const current = this.entityId.value === entityId
      if (current) {
        batch(() => {
          // All or nothing: the fields of the request go back to what the host has
          const overlay = this.overlays.value.get(componentId)
          if (overlay) this.setOverlay(componentId, { inflight: null, pending: overlay.pending })
          this.setError(componentId, messageOf(e))
        })
        // A denial also goes to the banner, which makes a readOnly one disable the writes
        if (errorCodeOf(e) !== undefined) this.options.onError?.("Failed to set the component's fields", e)
      } else {
        this.options.onError?.("Failed to set the component's fields", e)
      }
      return false
    }
    if (this.entityId.value !== entityId) return true
    batch(() => {
      this.versions.set(componentId, (this.versions.get(componentId) ?? 0) + 1)
      this.components.value = this.components.value.map((view) =>
        view.id === componentId
          ? { ...view, values: isObject(stored) ? stored : applyPatch(view.values, request) }
          : view
      )
      const overlay = this.overlays.value.get(componentId)
      if (overlay) this.setOverlay(componentId, { inflight: null, pending: overlay.pending })
    })
    // Another script has other fields
    if ("scriptUUID" in request) await this.syncLua(false)
    return true
  }

  // ==================== Adding and removing components ====================

  /** Adds a component of a listed type with its default values */
  async addComponent(typeName: string): Promise<void> {
    this.requireEditable()
    const entityId = this.entityId.value
    if (entityId === null) throw new Error("No object is selected")
    const type = this.types.value?.find((schema) => schema.typeName === typeName)
    if (type?.singleton && this.presentTypes.value.has(typeName)) {
      throw new Error(`An object can have only one ${typeName}`)
    }
    const added = await this.engine.addComponent(entityId, typeName)
    void this.checkNetworkNudge(typeName)
    if (this.entityId.value !== entityId) return
    batch(() => {
      // The scene's change event reads the object again; until then this one is shown
      if (!this.components.value.some((view) => view.id === added.componentId)) {
        this.components.value = [
          ...this.components.value,
          { id: added.componentId, type: typeName, values: isObject(added.values) ? added.values : {} },
        ]
      }
    })
    await this.syncLua(false)
  }

  /**
   * Scripts dropped on the inspector: adds a LuaComponent running each to the inspected object, one component per
   * script (the engine allows several, so an object that already has one gets another), all as one edit group so
   * one Undo takes them back. Each is AddComponent then SetComponentFields {scriptUUID}; nothing new in the protocol.
   * A refusal stops the rest and is thrown; what was added stays (one undo step).
   */
  async addScripts(scripts: readonly AssetEntry[]): Promise<void> {
    this.requireEditable()
    const entityId = this.entityId.value
    if (entityId === null) throw new Error("No object is inspected")
    const chosen = scripts.filter((script) => script.resourceType === ScriptResourceType)
    if (chosen.length === 0) throw new Error("That isn't a script")
    const type = this.types.value?.find((schema) => schema.typeName === LuaComponentType)
    if (type?.singleton && (this.presentTypes.value.has(LuaComponentType) || chosen.length > 1)) {
      throw new Error(`An object can have only one ${LuaComponentType}`)
    }
    const handle = this.options.groups ? await this.options.groups.begin(chosen.length > 1 ? "Add scripts" : "Add script") : null
    try {
      for (const script of chosen) {
        const added = await this.engine.addComponent(entityId, LuaComponentType)
        let values: unknown = added.values
        try {
          values = await this.engine.setComponentFields(entityId, added.componentId, { scriptUUID: script.uuid.toLowerCase() })
        } finally {
          if (this.entityId.value === entityId) {
            const view = { id: added.componentId, type: LuaComponentType, values: isObject(values) ? values : {} }
            this.components.value = [...this.components.value.filter((v) => v.id !== view.id), view]
          }
        }
      }
    } finally {
      if (this.options.groups) await this.options.groups.end(handle)
      // What the host has is the truth (its change events read the object again too)
      if (this.entityId.value === entityId) await this.refresh()
    }
    await this.syncLua(false)
  }

  /**
   * After `typeName` was added (here or to several objects): when it is a NetworkObject, asks the host whether the
   * network nudge shows and shows its hint (or takes it away). Never throws: a failed read leaves the nudge as it was.
   */
  async checkNetworkNudge(typeName: string): Promise<void> {
    if (typeName !== NetworkNudgeComponent || this.networkNudgeDismissed || !this.options.networkNudge) return
    const read = ++this.networkNudgeReads
    try {
      const hint = await this.options.networkNudge()
      if (!this.networkNudgeDismissed && read === this.networkNudgeReads) this.networkNudge.value = hint
    } catch {
      // Not worth an error of its own: the Network section shows the same answer
    }
  }

  /**
   * While the nudge shows, reads it again (the scene or the project changed: the NetworkObject was undone or removed, a
   * preset was chosen in Project Settings), so it goes when it no longer applies
   */
  recheckNetworkNudge(): Promise<void> {
    if (this.networkNudge.peek() === null) return Promise.resolve()
    return this.checkNetworkNudge(NetworkNudgeComponent)
  }

  /** The user closed the nudge (or followed it to the network settings): not shown again in this session */
  dismissNetworkNudge(): void {
    this.networkNudgeDismissed = true
    this.networkNudge.value = null
  }

  /**
   * Removes a component after asking; resolves false when the user said no. The host clears every reference to it in
   * the scene (and Undo puts them back).
   */
  async removeComponent(componentId: string): Promise<boolean> {
    this.requireEditable()
    const entityId = this.entityId.value
    const view = this.components.value.find((component) => component.id === componentId)
    if (entityId === null || !view) return false
    if (!(await this.options.confirm(`Remove ${view.type}?`, "Remove"))) return false
    // What was edited is gone with it: not sent, and a request already on its way may be refused (the component is
    // going): that isn't shown
    this.removing.add(componentId)
    try {
      this.cancelTimer(componentId)
      this.setOverlay(componentId, null)
      await this.sending.get(componentId)
      try {
        await this.engine.removeComponent(entityId, componentId)
      } finally {
        // Whatever happened, what the host has is the truth
        await this.refresh()
      }
    } finally {
      this.removing.delete(componentId)
    }
    return true
  }

  // ==================== The object's own properties ====================

  /**
   * Changes the object's name, active flag, tag or layer (SetEntityProperties). Shown at once; a refusal puts it back
   * and is in errors under EntityKey.
   */
  async setEntityProperties(properties: Partial<Pick<EntityHeader, "name" | "active" | "tag" | "layer">>): Promise<void> {
    this.requireEditable()
    const entityId = this.entityId.value
    const previous = this.header.value
    if (entityId === null || !previous) return
    const edits = ++this.headerEdits
    batch(() => {
      this.header.value = { ...previous, ...properties }
      this.setError(EntityKey, null)
    })
    try {
      await this.engine.setEntityProperties(entityId, properties)
    } catch (e) {
      if (this.entityId.value === entityId) {
        batch(() => {
          // Unless something newer replaced it meanwhile
          if (edits === this.headerEdits) this.header.value = previous
          this.setError(EntityKey, messageOf(e))
        })
        if (errorCodeOf(e) !== undefined) this.options.onError?.("Failed to change the object", e)
      } else {
        this.options.onError?.("Failed to change the object", e)
      }
    }
  }

  // ==================== The object's local transform ====================

  /**
   * Changes the object's LOCAL position, rotation (Euler degrees, euler.ts) and/or scale, as the gizmo does: one
   * SetLocalTransform with the whole local transform, the rotation as a quaternion, so one commit is one undo step.
   * Shown at once; a refusal puts the transform back and is in errors under EntityKey. The quaternion is only
   * computed again when the rotation was edited (a move never touches it), and an Euler triple that means the stored
   * rotation (180 where -180 was stored) is shown but not sent.
   */
  async setTransform(change: { position?: Vec3; rotation?: Vec3; scale?: Vec3 }): Promise<void> {
    this.requireEditable()
    const entityId = this.entityId.value
    const previous = this.transform.value
    const previousEuler = this.euler.value ?? (previous ? quatToEuler(previous.rotation) : null)
    if (entityId === null || !previous || !previousEuler) return
    const euler = change.rotation ?? previousEuler
    const rotated = change.rotation !== undefined && !vecEqual(change.rotation, previousEuler)
    const quat = rotated ? eulerToQuat(euler) : previous.rotation
    const next: LocalTransform = {
      position: change.position ?? previous.position,
      rotation: quat,
      scale: change.scale ?? previous.scale,
    }
    const same =
      vecEqual(next.position, previous.position) &&
      vecEqual(next.scale, previous.scale) &&
      (!rotated || quatsEquivalent(quat, previous.rotation))
    if (same) {
      // Nothing for the host, but what was typed is what is shown (another answer for the same rotation)
      if (rotated) this.euler.value = euler
      return
    }
    const edits = ++this.transformEdits
    const generation = this.transformGen
    this.transformInflight++
    batch(() => {
      this.transform.value = next
      this.euler.value = euler
      this.transformRev.value++
      this.setError(EntityKey, null)
    })
    try {
      await this.engine.setLocalTransform(entityId, next.position, next.rotation, next.scale)
    } catch (e) {
      if (this.entityId.value === entityId) {
        batch(() => {
          // Unless something newer replaced it meanwhile
          if (edits === this.transformEdits) {
            this.transform.value = previous
            this.euler.value = previousEuler
            this.transformRev.value++
          }
          this.setError(EntityKey, messageOf(e))
        })
        if (errorCodeOf(e) !== undefined) this.options.onError?.("Failed to set the transform", e)
      } else {
        this.options.onError?.("Failed to set the transform", e)
      }
    } finally {
      if (generation === this.transformGen) this.transformInflight--
    }
    // What the host has now (its scene change event may have come while this was on its way)
    if (generation === this.transformGen && this.transformInflight === 0) void this.refresh()
  }

  // ==================== References ====================

  /** The components of an object, for a component reference's picker; remembers them for the labels */
  async componentsOf(entityId: string): Promise<Array<{ id: string; type: string }>> {
    if (entityId === this.entityId.value) {
      return this.components.value.map((view) => ({ id: view.id, type: view.type }))
    }
    const data = await this.engine.getEntity(entityId)
    const list = data.entity.components.map((component) => ({ id: component.uuid, type: component.type }))
    const known = new Map(this.known.value)
    for (const component of list) known.set(component.id, { type: component.type, entityId })
    this.known.value = known
    this.scanned.add(entityId)
    return list
  }

  /** How many objects are read at most to find what a component reference points at */
  static readonly MaxResolveReads = 64

  /**
   * Finds which object a component UUID belongs to, reading the candidate objects (those whose component types could
   * hold it) one by one until it is found, at most MaxResolveReads of them; each is read once. Resolves with whether it
   * is known now. A component reference's label shows "Object > Type" once it is.
   */
  async resolveComponent(uuid: string, candidates: readonly string[]): Promise<boolean> {
    let reads = 0
    for (const entityId of candidates) {
      if (this.componentInfo(uuid)) return true
      if (entityId === this.entityId.value || this.scanned.has(entityId)) continue
      if (++reads > InspectorState.MaxResolveReads) break
      try {
        await this.componentsOf(entityId)
      } catch {
        this.scanned.add(entityId) // gone or unreadable: not asked again
      }
    }
    return this.componentInfo(uuid) !== undefined
  }
}
