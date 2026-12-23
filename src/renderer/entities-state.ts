// The Entities panel's state, without a DOM (protocol 1.48.0, EpicNicks/N2Engine#563): the entities of the running game's
// store. It polls the play host while it is shown and a game is live: how many entities have which components, the first
// handles that match the filter, and every value of the selected one. One round at a time; an answer for an earlier game or
// filter is dropped. Setting a value goes to the game alone: it is no edit of the scene.
import { batch, signal, type ReadonlySignal } from "@preact/signals-core"
import type { EntityComponentTypesInfo, StoreEntityInfo, StoreEntityListInfo } from "../protocol/protocol.generated"
import { errorTextOf, type JsonObject, type PlayCommands } from "../shared/api"

export const EntitiesPollMs = 500

/** How many handles the panel lists */
export const ShownEntities = 100

export interface EntitiesDeps {
  play: Pick<PlayCommands, "getEntityComponentTypes" | "listStoreEntities" | "getStoreEntities" | "setStoreEntityComponent">
  /** The game that runs (its number), or null */
  game: ReadonlySignal<number | null>
  /** Whether the host has the commands */
  supported: ReadonlySignal<boolean>
  every?(callback: () => void, ms: number): () => void
  hidden?(): boolean
}

const everyMs = (callback: () => void, ms: number): (() => void) => {
  const handle = setInterval(callback, ms)
  return () => clearInterval(handle)
}

export class EntitiesModel {
  readonly types = signal<EntityComponentTypesInfo | null>(null)
  readonly list = signal<StoreEntityListInfo | null>(null)
  /** Only entities that have all of these */
  readonly filter = signal<readonly string[]>([])
  readonly selected = signal<string | null>(null)
  /** The selected entity's values; null while they are read, and once it is gone */
  readonly entity = signal<StoreEntityInfo | null>(null)
  readonly gone = signal(false)
  readonly error = signal<string | null>(null)
  /** Why the last value could not be set, until the next one is */
  readonly refused = signal<string | null>(null)

  private stopTimer: (() => void) | null = null
  private busy = false
  /** Counts what makes an answer on its way out of date: another game, filter or selection, or a value that was set */
  private epoch = 0
  private game: number | null = null

  constructor(private readonly deps: EntitiesDeps) {}

  get blockedReason(): string | null {
    if (!this.deps.supported.value) return "This host can't list entities (it is older than protocol 1.48.0)."
    if (this.deps.game.value === null) return "Entities exist while a game runs. Press Play."
    return null
  }

  start(): void {
    if (this.stopTimer) return
    this.stopTimer = (this.deps.every ?? everyMs)(() => void this.poll(), EntitiesPollMs)
    void this.poll()
  }

  stop(): void {
    this.stopTimer?.()
    this.stopTimer = null
  }

  setFilter(components: readonly string[]): void {
    this.epoch++
    this.filter.value = [...components]
    void this.poll()
  }

  select(entity: string | null): void {
    this.epoch++
    batch(() => {
      this.selected.value = entity
      this.entity.value = null
      this.gone.value = false
      this.refused.value = null
    })
    void this.poll()
  }

  /** Sets fields of a component of the selected entity in the running game */
  async set(component: string, value: JsonObject): Promise<void> {
    const entity = this.selected.value
    if (entity === null) return
    const epoch = ++this.epoch // a read that began before must not show the old value again
    try {
      const now = await this.deps.play.setStoreEntityComponent(entity, component, value)
      if (epoch !== this.epoch) return
      batch(() => {
        this.entity.value = now
        this.refused.value = null
      })
    } catch (e) {
      if (epoch === this.epoch) this.refused.value = errorTextOf(e)
    }
  }

  private clear(): void {
    this.epoch++
    batch(() => {
      this.types.value = null
      this.list.value = null
      this.filter.value = []
      this.selected.value = null
      this.entity.value = null
      this.gone.value = false
      this.error.value = null
      this.refused.value = null
    })
  }

  async poll(): Promise<void> {
    const game = this.blockedReason === null ? this.deps.game.value : null
    if (game !== this.game) {
      this.game = game
      this.clear()
    }
    if (game === null || this.busy || this.deps.hidden?.()) return
    this.busy = true
    const epoch = this.epoch
    const selected = this.selected.value
    try {
      const { play } = this.deps
      const [list, entities, types] = await Promise.all([
        play.listStoreEntities([...this.filter.value], ShownEntities),
        selected === null ? [] : play.getStoreEntities([selected]),
        // A system can describe new types when its file is saved: read again only when a name is not known
        this.types.value ?? play.getEntityComponentTypes(),
      ])
      if (epoch !== this.epoch) return
      const known = new Set(types.types.map((type) => type.typeName))
      const unknown = list.sets.some((set) => set.components.some((name) => !known.has(name)))
      batch(() => {
        this.list.value = list
        this.types.value = unknown && this.types.value !== null ? null : types
        this.entity.value = entities[0] ?? null
        this.gone.value = selected !== null && entities.length === 0
        this.error.value = null
      })
    } catch (e) {
      if (epoch === this.epoch) this.error.value = errorTextOf(e)
    } finally {
      this.busy = false
      if (epoch !== this.epoch && this.game !== null && this.stopTimer) void this.poll()
    }
  }
}
