// Recordings of the Profiler panel (protocol 1.54.0), without a DOM: starts one in the running game, waits for it, reads the
// capture and keeps what the engine's analysis says of it (src/protocol/profile.ts, the module n2build uses). It outlives
// the panel, which is unmounted while hidden: a recording goes on and its result is kept.
import { batch, computed, signal, type ReadonlySignal } from "@preact/signals-core"
import {
  compareCaptures,
  counterSeries,
  frameScopes,
  readCapture,
  reportOf,
  type ProfileCapture,
  type ProfileComparison,
  type ProfileCounterSeries,
  type ProfileFrameScope,
  type ProfileLane,
  type ProfileLevel,
  type ProfileReport,
  type ProfileScope,
} from "../protocol/profile"
import type { ProfileInfo } from "../protocol/protocol.generated"
import { errorTextOf, type JsonObject, type ProfileFile } from "../shared/api"

export const ProfilePollMs = 200
export const DefaultProfileFrames = 300
/** With 64 MB on the main thread some 4 million events: more than the most frames at 400 scopes each */
export const MaxProfileFrames = 10000
export const DefaultSlowMs = 33

export const ProfilerTooOldReason = "This host cannot record a profile (it is older than protocol 1.54.0, or was built without the profiler)."

/** An opened capture and what the panel shows of it */
export interface OpenProfile {
  name: string
  bytes: Uint8Array
  capture: ProfileCapture
  report: ProfileReport
  counters: ProfileCounterSeries[]
  /** It is in a file */
  saved: boolean
}

export interface ProfileDeps {
  /** A local game runs or is paused */
  live: ReadonlySignal<boolean>
  /** The host lists the profiler capability */
  supported: ReadonlySignal<boolean>
  start(options: JsonObject): Promise<ProfileInfo>
  stop(): Promise<ProfileInfo>
  info(): Promise<ProfileInfo>
  download(): Promise<Uint8Array>
  pauseGame(): Promise<void>
  save(bytes: Uint8Array, name: string): Promise<string | null>
  open(): Promise<ProfileFile | null>
  wait?(ms: number): Promise<void>
}

export interface RecordOptions {
  frames: number
  /** End at the first frame whose work takes longer, and pause the game there */
  slowerThanMs: number | null
  level: ProfileLevel
}

export type SortKey = "name" | "selfMs" | "totalMs" | "callsPerFrame" | "maxFrameMs" | "allocatedBytes"
export type ProfileStatus = "idle" | "starting" | "recording" | "reading"

export class ProfileModel {
  readonly status = signal<ProfileStatus>("idle")
  readonly recorded = signal(0)
  readonly error = signal<string | null>(null)
  /** What the last recording did that the person should know: no slow frame came, for one */
  readonly note = signal<string | null>(null)
  readonly open = signal<OpenProfile | null>(null)
  /** The profile that `open` is compared with */
  readonly before = signal<OpenProfile | null>(null)
  /** The frame the timeline shows: an index into capture.frames */
  readonly frame = signal(0)
  /** Whether the table is of that frame alone */
  readonly oneFrame = signal(false)
  readonly sort = signal<{ key: SortKey; ascending: boolean }>({ key: "selfMs", ascending: false })
  readonly filter = signal("")

  readonly lanes = computed((): Array<ProfileLane & { scopes: ProfileFrameScope[] }> => {
    const open = this.open.value
    return open ? frameScopes(open.capture, this.frame.value) : []
  })
  private readonly scopes = computed((): ProfileScope[] => {
    const open = this.open.value
    if (!open) return []
    const range = this.oneFrame.value ? { first: this.frame.value, last: this.frame.value } : undefined
    return reportOf(open.capture, { limit: Infinity, worst: 0, range }).scopes
  })
  /** The table's rows, filtered and sorted */
  readonly rows = computed((): ProfileScope[] => {
    const wanted = this.filter.value.trim().toLowerCase()
    const { key, ascending } = this.sort.value
    const rows = wanted === "" ? [...this.scopes.value] : this.scopes.value.filter((row) => `${row.name}\n${row.source ?? ""}\n${row.category}`.toLowerCase().includes(wanted))
    const order = (a: ProfileScope, b: ProfileScope): number => {
      const [x, y] = [a[key], b[key]]
      return typeof x === "string" ? x.localeCompare(y as string) : x - (y as number)
    }
    return rows.sort((a, b) => (ascending ? order(a, b) : order(b, a)))
  })
  readonly comparison = computed((): ProfileComparison | null => {
    const [before, after] = [this.before.value, this.open.value]
    return before && after && before !== after ? compareCaptures(before.capture, after.capture, { limit: 50 }) : null
  })

  private stopAsked = false
  private count = 0

  constructor(private readonly deps: ProfileDeps) {}

  /** Why nothing can be recorded now, or null */
  get blockedReason(): string | null {
    if (!this.deps.live.value) return "Press Play first: a recording is of the running game."
    if (!this.deps.supported.value) return ProfilerTooOldReason
    return null
  }

  async record(options: RecordOptions): Promise<void> {
    if (this.status.value !== "idle" || this.blockedReason !== null) return
    batch(() => {
      this.status.value = "starting"
      this.recorded.value = 0
      this.error.value = null
      this.note.value = null
    })
    this.stopAsked = false
    try {
      let info = await this.deps.start({
        frames: Math.min(MaxProfileFrames, Math.max(1, Math.round(options.frames))),
        level: options.level,
        ...(options.slowerThanMs === null ? {} : { slowerThanMs: options.slowerThanMs }),
      })
      if (!info.ok) throw new Error(info.error ?? "The recording could not begin")
      const id = info.id
      this.status.value = "recording"
      while (info.state !== "ready") {
        await (this.deps.wait ?? waitMs)(ProfilePollMs)
        if (!this.deps.live.value) throw new Error("The game ended before the recording did")
        info = this.stopAsked ? await this.deps.stop() : await this.deps.info()
        this.recorded.value = info.frames
        if (info.id !== id) throw new Error("Another recording took the place of this one")
        if (this.stopAsked && info.state !== "ready") throw new Error("No frame was recorded: a paused game makes none")
      }
      const slow = info.endedBy === "slowFrame"
      if (slow) await this.deps.pauseGame()
      this.status.value = "reading"
      const bytes = await this.deps.download()
      const opened = openProfile(`Recording ${++this.count}`, bytes, false)
      this.show(opened)
      if (options.slowerThanMs !== null) {
        this.note.value = slow
          ? `The game is paused: a frame took longer than ${options.slowerThanMs} ms.`
          : `No frame took longer than ${options.slowerThanMs} ms: these are the ones that ran.`
      }
    } catch (e) {
      this.error.value = errorTextOf(e)
    } finally {
      this.status.value = "idle"
    }
  }

  /** Ends the recording with the frames it has */
  stop(): void {
    this.stopAsked = true
  }

  async save(): Promise<void> {
    const open = this.open.value
    if (!open) return
    await this.attempt(async () => {
      const name = await this.deps.save(open.bytes, open.name)
      if (name === null) return
      const saved = { ...open, name, saved: true }
      batch(() => {
        if (this.before.value === open) this.before.value = saved
        if (this.open.value === open) this.open.value = saved
      })
    })
  }

  async openFile(): Promise<void> {
    await this.attempt(async () => {
      const file = await this.deps.open()
      if (file) this.show(openProfile(file.name, file.bytes, true))
    })
  }

  /** Compares the shown profile with an older one from a file */
  async compareWithFile(): Promise<void> {
    await this.attempt(async () => {
      const file = await this.deps.open()
      if (file) this.before.value = openProfile(file.name, file.bytes, true)
    })
  }

  /** Keeps the shown profile as the one the next recording is compared with */
  keepAsBefore(): void {
    this.before.value = this.open.value
  }

  endComparison(): void {
    this.before.value = null
  }

  selectFrame(index: number): void {
    const frames = this.open.value?.capture.frames.length ?? 0
    if (frames > 0) this.frame.value = Math.min(frames - 1, Math.max(0, index))
  }

  sortBy(key: SortKey): void {
    const now = this.sort.value
    // A first click puts the most, or the first letter, on top
    this.sort.value = { key, ascending: now.key === key ? !now.ascending : key === "name" }
  }

  private show(profile: OpenProfile): void {
    batch(() => {
      this.open.value = profile
      this.oneFrame.value = false
      // The slowest frame is what one looks for
      const worst = profile.report.worstFrames[0]?.frame
      this.frame.value = Math.max(0, profile.capture.frames.findIndex((frame) => frame.number === worst))
    })
  }

  private async attempt(what: () => Promise<void>): Promise<void> {
    this.error.value = null
    try {
      await what()
    } catch (e) {
      this.error.value = errorTextOf(e)
    }
  }
}

const waitMs = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

export function openProfile(name: string, bytes: Uint8Array, saved: boolean): OpenProfile {
  const capture = readCapture(bytes)
  // The limit is for the Lua functions; the table of scopes has its own rows
  return { name, bytes, capture, report: reportOf(capture, { limit: 100, worst: 1 }), counters: counterSeries(capture), saved }
}

// ==================== The timeline ====================

/** How a scope is coloured: what kind of work it is. In a fixed order, and always beside its name */
export const ScopeGroups = [
  { id: "script", label: "Scripts and plugins", categories: ["script", "user", "plugin"] },
  { id: "component", label: "Components and systems", categories: ["component", "system", "animation", "particles", "navigation", "ui"] },
  { id: "physics", label: "Physics", categories: ["physics"] },
  { id: "render", label: "Rendering", categories: ["render"] },
  { id: "lua", label: "Lua garbage collection", categories: ["lua"] },
  { id: "engine", label: "Engine and editor", categories: [] },
] as const
export type ScopeGroup = (typeof ScopeGroups)[number]["id"]

export const groupOf = (category: string): ScopeGroup => ScopeGroups.find((group) => (group.categories as readonly string[]).includes(category))?.id ?? "engine"

export interface TimeWindow {
  from: number
  to: number
}

/** The scopes of a lane that can be seen in the window: narrower ones than `least` (a share of its width) are counted */
export function visibleScopes(scopes: readonly ProfileFrameScope[], window: TimeWindow, least = 0.0015): { shown: ProfileFrameScope[]; tooNarrow: number } {
  const span = window.to - window.from
  let tooNarrow = 0
  const shown = scopes.filter((scope) => {
    if (scope.beginMs >= window.to || scope.beginMs + scope.totalMs <= window.from) return false
    if (scope.totalMs >= span * least) return true
    tooNarrow++
    return false
  })
  return { shown, tooNarrow }
}

/** The window made `factor` times as wide around `at`, inside [0, end] */
export function zoomed(window: TimeWindow, factor: number, end: number, at = (window.from + window.to) / 2): TimeWindow {
  const span = Math.min(end, Math.max(0.005, (window.to - window.from) * factor))
  const share = (at - window.from) / (window.to - window.from)
  const from = Math.min(end - span, Math.max(0, at - share * span))
  return { from, to: from + span }
}
