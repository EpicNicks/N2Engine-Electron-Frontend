// The Build Settings panel's state, without a DOM (build targets stage 3): the targets n2build knows and what each needs
// on this machine (doctor), the project's per-target settings (project.n2proj's build.targets) with the user's unsent
// edits, and the build itself: progress, log, result, cancel. Given its pieces (or fakes), so it is unit tested in Node;
// the panel (build-settings-panel.tsx) only draws it.
//
// The rules it keeps:
//  - settings are written with SetBuildTargets as a minimal merge patch (an emptied field removes its key); a viewer,
//    a read-only host, or a host before protocol 1.29.0 cannot change them;
//  - the application icon (build.icon, for every target without its own) is written with SetBuildSettings as soon as it
//    is picked; a host before protocol 1.36.0 cannot change it; the stored font atlases (build.fontAtlases) likewise,
//    from protocol 1.56.0;
//  - a target turned off (enabled: false) is hidden from the list until "Show turned-off targets";
//  - n2build reads the saved project, so a target with unapplied edits is not built until they are applied or reverted;
//  - with a remote host there is no Build button: builds run on this machine, from the project folder on its disk;
//  - no field here is ever a secret: signing is a profile's name, resolved by n2build from the user's own settings.
import { computed, effect, signal, type ReadonlySignal } from "@preact/signals-core"
import type { ProjectInfoResponse } from "../protocol/protocol.generated"
import type {
  BuildApi,
  BuildEvent,
  BuildPlayerSource,
  BuildRequest,
  BuildPolicyState,
  BuildState,
  BuildTargetInfo,
  BuildUpdate,
  DoctorReport,
  GameForwardState,
  HostBuildFiles,
  JsonObject,
  N2BuildLocation,
} from "../shared/api"
import { InitialBuildState, InitialGameForwardState, errorTextOf } from "../shared/api"
import { type GameReach, NativeRunReason, ServedTarget, defaultGameReach, serveRefusal } from "../protocol/remote-build"
import type { PreviewAsset } from "./asset-previews"
import { definePref, v, type PrefScopeView } from "./prefs"
import type { HostRole } from "./store"

/** The capability a host lists in Hello when it has SetBuildTargets (protocol 1.29.0) */
export const BuildTargetsCapability = "buildTargets"
/** The capability a host lists in Hello when SetBuildSettings takes icon (protocol 1.36.0) */
export const BuildIconCapability = "buildIcon"
/** The capability a host lists in Hello when SetBuildSettings takes fontAtlases (protocol 1.56.0) */
export const FontAtlasesCapability = "fontAtlases"

/** What a remote host that builds shows instead of RemoteBuildNote */
export const HostBuildNote =
  "Builds run on the remote host, from its copy of the project, with its n2build, compiler and disk. The output is a path on the host, shown in the log; a host that can make an archive offers it for download, and one that lists its build files shows them, with sizes, for its owner to delete. Build and Run of the web target serves the game on the host and reaches it the way chosen under Reach the game, to open in your browser; native targets are built only, and opening the folder is not offered here."

/** What Reach the game's two choices are (frontend #106); docs/editor/remote-builds.html has the rest */
export const ReachHelp =
  "Separate connection (recommended) opens a second ssh forward to the game, beside the editor's own tunnel: the game is reached at the tunnel's speed, and it needs an ssh connection. Through the editor carries the game over the editor's own connection to the host (protocol 1.43.0): no extra tunnel, and it works at a direct address too, but the editor and the game share one link and its bandwidth (the host caps the game's share). Remembered for this remote."

export const RemoteBuildNote =
  "Builds run on this machine, from the project folder on its disk. This editor is connected to a remote host, so there is no Build button here: build on the machine that has the project."
export const OldHostNote = "This host is older than protocol 1.29.0 (no buildTargets capability): the settings can be read but not changed."
export const OldHostIconNote = "This host is older than protocol 1.36.0 (no buildIcon capability): set an icon for each target below."
export const OldHostFontAtlasesNote = "This host is older than protocol 1.56.0 (no fontAtlases capability): choose for each target below."
export const UnappliedNote = "Apply or revert this target's changes first: n2build builds from the saved project."

/** At most this many log lines are kept (the oldest go first) */
export const MaxLogLines = 5000

/** "Open containing folder after build", the user's choice on this machine: on unless turned off */
export const OpenFolderAfterBuildPref = definePref({ key: "build.openFolder", scope: "user", default: true, validate: v.boolean })

/** The fields of a target's form. Text in the form; "" means "not set" (the key is removed on Apply). */
export const BuildFields = [
  "enabled",
  "displayName",
  "appId",
  "version",
  "buildNumber",
  "config",
  "pack",
  "fontAtlases",
  "orientations",
  "renderer",
  "icon",
  "modules.physics3d",
  "modules.physics2d",
  "modules.particles",
  "modules.softbodies",
  "modules.navigation",
  "modules.animation",
  "modules.textshaping",
  "modules.audio",
  "modules.ui",
  "modules.network",
  "modules.scripting",
  "modules.vulkan",
  "modules.webgpu",
  "signing.profile",
] as const
export type BuildField = (typeof BuildFields)[number]

export const Choices: Partial<Record<BuildField, readonly string[]>> = {
  enabled: ["true", "false"],
  config: ["debug", "release"],
  pack: ["zip", "stored", "7z", "folder"],
  fontAtlases: ["true", "false"],
  renderer: ["auto", "software", "opengl", "vulkan", "webgpu"],
  "modules.physics3d": ["none", "physx", "jolt", "both"],
  "modules.physics2d": ["true", "false"],
  "modules.particles": ["true", "false"],
  "modules.softbodies": ["true", "false"],
  "modules.navigation": ["true", "false"],
  "modules.animation": ["true", "false"],
  "modules.textshaping": ["true", "false"],
  "modules.audio": ["true", "false"],
  "modules.ui": ["true", "false"],
  "modules.network": ["true", "false"],
  "modules.scripting": ["true", "false"],
  "modules.vulkan": ["true", "false"],
  "modules.webgpu": ["true", "false"],
}

/** The directions a mobile build can allow, where the top of the device points (engine build.targets orientations) */
export const Directions = ["portrait", "landscape-left", "portrait-upside-down", "landscape-right"] as const
export type Direction = (typeof Directions)[number]

/** The orientations field's text when nothing is ticked ("" means "not set": every direction) */
export const NoDirections = "none"

/** The coarse build.targets orientation values and what each allows: what engines without orientations understand */
const CoarseOrientations: Readonly<Record<string, readonly Direction[]>> = {
  any: Directions,
  landscape: ["landscape-left", "landscape-right"],
  portrait: ["portrait", "portrait-upside-down"],
}

/** The orientations field's text for a set of directions: in Directions' order, "" for all of them */
export function directionsText(directions: readonly string[]): string {
  const ticked = Directions.filter((d) => directions.includes(d))
  if (ticked.length === Directions.length) return ""
  return ticked.length === 0 ? NoDirections : ticked.join(",")
}

/** The directions the orientations field's text allows */
export function directionsOf(text: string): Direction[] {
  if (text === "") return [...Directions]
  const named = text.split(",")
  return Directions.filter((d) => named.includes(d))
}

/**
 * The two keys that save the field: every direction removes both; both landscapes or both portraits are written as the
 * coarse orientation; any other set as the orientations list. A project never holds both.
 */
function orientationKeys(text: string): { orientation: string | null; orientations: Direction[] | null } {
  if (text === "") return { orientation: null, orientations: null }
  const coarse = Object.keys(CoarseOrientations).find((name) => directionsText(CoarseOrientations[name]!) === text)
  return coarse ? { orientation: coarse, orientations: null } : { orientation: null, orientations: directionsOf(text) }
}

/** Every field whose only choices are true and false is sent as a boolean */
const BooleanFields = new Set<BuildField>(BuildFields.filter((f) => Choices[f]?.join() === "true,false"))

/** The rules SetBuildTargets applies (engine IO::BuildTargets), checked before sending so the form can say what is wrong */
export function fieldError(field: BuildField, text: string): string | null {
  if (text === "") return null
  const choices = Choices[field]
  if (choices && !choices.includes(text)) return `One of: ${choices.join(", ")}`
  switch (field) {
    case "orientations":
      return text === NoDirections ? "Allow at least one orientation" : null
    case "displayName":
      // eslint-disable-next-line no-control-regex
      return text.length > 64 || /[\u0000-\u001f\u007f]/.test(text) ? "1 to 64 characters, no control characters" : null
    case "appId":
      return text.length <= 150 && /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/.test(text)
        ? null
        : "A reverse-domain id such as com.example.game: two or more parts of letters, digits and _, each starting with a letter"
    case "version":
      return /^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(text) ? null : "major.minor.patch, each part 1 to 5 digits"
    case "buildNumber": {
      const n = Number(text)
      return /^\d{1,10}$/.test(text) && n >= 1 && n <= 2100000000 ? null : "A whole number from 1 to 2100000000"
    }
    case "icon":
      return /^res:\/\/.+\.png$/i.test(text) ? null : "A res:// path to a .png in the assets folder"
    case "signing.profile":
      return /^[A-Za-z0-9._-]{1,64}$/.test(text) ? null : "A profile's name from your n2build.json (letters, digits, . _ -), never the key itself"
    default:
      return null
  }
}

type Json = unknown
const isObject = (v: Json): v is JsonObject => typeof v === "object" && v !== null && !Array.isArray(v)

/** project.n2proj's build.targets ({} when absent) */
export function targetsOf(info: ProjectInfoResponse | null): JsonObject {
  const build = (info?.project as unknown as { build?: Json } | undefined)?.build
  const targets = isObject(build) ? build.targets : undefined
  return isObject(targets) ? targets : {}
}

/** project.n2proj's build.icon, the application icon ("" when not set) */
export function projectIconOf(info: ProjectInfoResponse | null): string {
  const build = (info?.project as unknown as { build?: Json } | undefined)?.build
  const icon = isObject(build) ? build.icon : undefined
  return typeof icon === "string" ? icon : ""
}

/** Whether packages hold the fonts' finished atlases: project.n2proj's build.fontAtlases, on unless it is false */
export function projectFontAtlasesOf(info: ProjectInfoResponse | null): boolean {
  const build = (info?.project as unknown as { build?: Json } | undefined)?.build
  return !isObject(build) || build.fontAtlases !== false
}

/** A field's saved value as the form's text ("" when not set) */
export function savedText(settings: JsonObject, field: BuildField): string {
  if (field === "orientations") {
    const list = settings.orientations
    if (Array.isArray(list)) return directionsText(list.filter((d): d is string => typeof d === "string"))
    const coarse = settings.orientation
    return typeof coarse === "string" && Object.hasOwn(CoarseOrientations, coarse) ? directionsText(CoarseOrientations[coarse]!) : ""
  }
  const [head, tail] = field.split(".") as [string, string | undefined]
  let value: Json = settings[head]
  if (tail !== undefined) value = isObject(value) ? value[tail] : undefined
  if (value === undefined || value === null) return ""
  return typeof value === "string" ? value : JSON.stringify(value)
}

/** The form's text as the JSON value to send: null removes the key */
export function fieldValue(field: BuildField, text: string): Json {
  if (text === "") return null
  if (BooleanFields.has(field)) return text === "true"
  if (field === "buildNumber") return Number(text)
  return text
}

export interface BuiltPatch {
  /** The merge patch for this target ({displayName: "X", modules: {physics3d: null}}), or null when nothing changed */
  patch: JsonObject | null
  changed: BuildField[]
  errors: Partial<Record<BuildField, string>>
}

/** The minimal merge patch of a target's edits against its saved settings */
export function buildPatch(saved: JsonObject, edits: Readonly<Partial<Record<BuildField, string>>>): BuiltPatch {
  const patch: JsonObject = {}
  const changed: BuildField[] = []
  const errors: Partial<Record<BuildField, string>> = {}
  for (const field of BuildFields) {
    const text = edits[field]
    if (text === undefined || text === savedText(saved, field)) continue
    const error = fieldError(field, text)
    if (error) errors[field] = error
    changed.push(field)
    if (field === "orientations") {
      // Two keys save it: only the ones the project has, or gets, are in the patch
      for (const [key, value] of Object.entries(orientationKeys(text))) {
        if (value !== null || saved[key] !== undefined) patch[key] = value
      }
      continue
    }
    const [head, tail] = field.split(".") as [string, string | undefined]
    const value = fieldValue(field, text)
    if (tail === undefined) {
      patch[head] = value
    } else if (head === "signing") {
      // signing holds the profile and nothing else: removing the profile removes signing
      patch.signing = value === null ? null : { profile: value }
    } else {
      const inner = isObject(patch[head]) ? (patch[head] as JsonObject) : {}
      inner[tail] = value
      patch[head] = inner
    }
  }
  return { patch: changed.length > 0 ? patch : null, changed, errors }
}

/** One line of the build log, as the panel shows it */
export interface LogLine {
  kind: "out" | "err" | "step" | "warning" | "result"
  text: string
}

/** Where the player came from, as the panel says it (n2build's player cache); empty for a target the cache is not for */
export function playerText(player: BuildPlayerSource | undefined): string {
  if (player === "cached") return "from the player cache, nothing compiled"
  // Whether it was then kept is n2build's log line ("Player cached as ...") or its warning: a store can fail
  if (player === "compiled") return "compiled"
  return ""
}

function playerNote(player: BuildPlayerSource | undefined): string {
  const text = playerText(player)
  return text ? ` (player ${text})` : ""
}

/** What an n2build event adds to the log (doctor and targets events add nothing) */
export function logLineOf(event: BuildEvent): LogLine | null {
  switch (event.type) {
    case "log":
      return { kind: event.stream === "stderr" ? "err" : "out", text: event.text }
    case "step":
      return { kind: "step", text: `==> ${event.title}` }
    case "warning":
      return { kind: "warning", text: `warning: ${event.text}` }
    case "result":
      if (!event.ok) return { kind: "result", text: `Failed: ${event.error ?? "n2build reported a failure"}` }
      if (event.url) return { kind: "result", text: `Serving at ${event.url}` }
      return { kind: "result", text: `Done: ${event.output ?? ""}${event.archive ? ` (archive: ${event.archive})` : ""}${playerNote(event.player)}` }
    default:
      return null
  }
}

/** A target in the list: what n2build knows here, the project's settings for it, or both */
export interface TargetRow {
  name: string
  displayName: string
  /** n2build knows it on this machine */
  known: boolean
  buildableHere: boolean
  hostSystems: string[]
  enabled: boolean
}

export interface BuildSettingsDeps {
  build: Pick<BuildApi, "state" | "onUpdate" | "list" | "doctor" | "start" | "cancel"> &
    Partial<
      Pick<BuildApi, "download" | "files" | "deleteFiles" | "game" | "onGame" | "openGame" | "copyGameAddress" | "reconnectGame" | "gameReach" | "setGameReach">
    >
  getProjectInfo(): Promise<ProjectInfoResponse>
  setBuildTargets(patch: JsonObject): Promise<ProjectInfoResponse>
  setBuildSettings(patch: JsonObject): Promise<ProjectInfoResponse>
  connected: ReadonlySignal<boolean>
  /** EditorStore.readOnlyReason: why nothing can be written, or null */
  readOnlyReason: ReadonlySignal<string | null>
  role: ReadonlySignal<HostRole | null>
  projectChangeCount: ReadonlySignal<number>
  /** The owner's say over builds an AI agent asks for (window.build); without it the panel shows no such setting */
  policy?: Pick<BuildApi, "policy" | "setPolicy" | "onPolicy">
  /** The host is remote: no builds from here, unless it has the remoteBuild capability (remoteBuilds) */
  remote: ReadonlySignal<boolean>
  /** The host lists the remoteBuild capability (protocol 1.38.0): a remote host then builds, when its own gate is open */
  remoteBuilds?: ReadonlySignal<boolean>
  /** The host lists the buildArtifacts capability (protocol 1.40.0): it makes an archive and sends it */
  remoteArtifacts?: ReadonlySignal<boolean>
  /** The host lists the buildFiles capability (protocol 1.41.0): it lists what its builds left and deletes some of it */
  remoteFiles?: ReadonlySignal<boolean>
  /** The host lists the buildServe capability (protocol 1.42.0): Build and Run of the web target serves the game there */
  remoteServe?: ReadonlySignal<boolean>
  /** The remote host is reached at its own address, without ssh (HostState.direct): no Separate connection to the game */
  remoteDirect?: ReadonlySignal<boolean>
  /** The host lists the portForward capability (protocol 1.43.0): it can carry the game through the editor */
  remotePortForward?: ReadonlySignal<boolean>
  /** The host lists the buildTargets capability (protocol 1.29.0) */
  supported: ReadonlySignal<boolean>
  /** The host lists the buildIcon capability (protocol 1.36.0) */
  iconSupported: ReadonlySignal<boolean>
  /** The host lists the fontAtlases capability (protocol 1.56.0) */
  fontAtlasesSupported: ReadonlySignal<boolean>
  /** The user's preferences: OpenFolderAfterBuildPref */
  prefs: Pick<PrefScopeView<"user">, "get" | "set">
  /** The project's .png assets, for the icon's picker; without it the icon is typed */
  listImages?(): Promise<PreviewAsset[]>
}

/** The listing's assets an icon can be: .png files of their own (not a model's embedded texture) */
export function iconCandidates<T extends PreviewAsset>(assets: readonly T[]): T[] {
  return assets
    .filter((a) => a.type === "Texture" && !a.path.includes("#") && a.path.toLowerCase().endsWith(".png"))
    .sort((a, b) => a.path.localeCompare(b.path))
}

export class BuildSettingsModel {
  readonly info = signal<ProjectInfoResponse | null>(null)
  readonly loadError = signal<string | null>(null)
  readonly targets = signal<BuildTargetInfo[]>([])
  readonly location = signal<N2BuildLocation | null>(null)
  readonly listError = signal<string | null>(null)
  readonly selected = signal<string | null>(null)
  readonly showDisabled = signal(false)
  /** Doctor reports by target (null while asked), and why asking failed */
  readonly doctor = signal<Readonly<Record<string, DoctorReport | null>>>({})
  readonly doctorErrors = signal<Readonly<Record<string, string>>>({})
  readonly edits = signal<Readonly<Record<string, Readonly<Partial<Record<BuildField, string>>>>>>({})
  readonly applying = signal(false)
  readonly applyError = signal<string | null>(null)
  /** Why the host refused the last application icon */
  readonly iconError = signal<string | null>(null)
  /** Why the host refused the last change of the stored font atlases */
  readonly fontAtlasesError = signal<string | null>(null)
  readonly buildState = signal<BuildState>(InitialBuildState)
  readonly log = signal<readonly LogLine[]>([])
  /** Why the last Build or Cancel was refused before n2build started */
  readonly startError = signal<string | null>(null)
  readonly config = signal<"" | "debug" | "release">("")
  readonly archive = signal<"" | "zip" | "7z">("")
  /** A Build opens the folder holding what it built (not Build and Run) */
  readonly openFolder = signal(true)
  /**
   * The next build on this machine compiles the player even when n2build's player cache has it (--rebuild-engine). One
   * build only, and never remembered: left on, every build would compile the engine again, which the cache is there to avoid
   */
  readonly rebuildEngine = signal(false)
  /** The owner's settings for an AI agent's builds on the remote host (null until read, or without a policy) */
  readonly agentPolicy = signal<BuildPolicyState | null>(null)
  readonly policyError = signal<string | null>(null)
  /** The remote host's build files (null: not asked yet), why the last ask failed, and what the last delete did */
  readonly hostFiles = signal<HostBuildFiles | null>(null)
  readonly hostFilesError = signal<string | null>(null)
  readonly hostFilesBusy = signal(false)
  readonly hostFilesNote = signal<string | null>(null)
  /** The entry (its id), or "all", the person is being asked to confirm deleting; null when none */
  readonly confirmDelete = signal<string | null>(null)
  /** A download of the host's archive is running, and why the last one failed */
  readonly downloading = signal(false)
  readonly downloadError = signal<string | null>(null)
  /** Where the last download was saved (null when none, or the dialog was closed) */
  readonly downloaded = signal<string | null>(null)
  /** The forward to the game a remote host serves (protocol 1.42.0), and why the last Open, Copy or Reconnect failed */
  readonly game = signal<GameForwardState>(InitialGameForwardState)
  readonly gameError = signal<string | null>(null)
  /** The address was just copied (the button says so for a moment) */
  readonly gameCopied = signal(false)
  /** Reach the game, as the main process remembers it for this remote (null until read) */
  readonly reach = signal<GameReach | null>(null)
  readonly reachError = signal<string | null>(null)

  /** The pictures the icon's picker offers (empty until read, or when they can't be) */
  readonly images = signal<readonly PreviewAsset[]>([])

  private reads = 0
  private disposer: (() => void) | null = null
  private listening = false

  constructor(private readonly deps: BuildSettingsDeps) {
    this.openFolder.value = deps.prefs.get(OpenFolderAfterBuildPref)
  }

  /** The project's build.targets */
  readonly saved: ReadonlySignal<JsonObject> = computed(() => targetsOf(this.info.value))

  /** n2build's targets, then the project's own (a private target this machine lacks), with turned-off ones hidden */
  readonly rows: ReadonlySignal<TargetRow[]> = computed(() => {
    const saved = this.saved.value
    const rows: TargetRow[] = this.targets.value.map((t) => ({
      name: t.name,
      displayName: t.displayName,
      known: true,
      buildableHere: t.buildableHere,
      hostSystems: t.hostSystems,
      enabled: !(isObject(saved[t.name]) && (saved[t.name] as JsonObject).enabled === false),
    }))
    for (const name of Object.keys(saved).sort()) {
      if (rows.some((r) => r.name === name)) continue
      const s = saved[name]
      rows.push({ name, displayName: name, known: false, buildableHere: false, hostSystems: [], enabled: !(isObject(s) && s.enabled === false) })
    }
    return rows
  })
  readonly visibleRows: ReadonlySignal<TargetRow[]> = computed(() =>
    this.showDisabled.value ? this.rows.value : this.rows.value.filter((r) => r.enabled)
  )
  readonly hiddenCount: ReadonlySignal<number> = computed(() => this.rows.value.filter((r) => !r.enabled).length)
  readonly current: ReadonlySignal<TargetRow | null> = computed(() => {
    const rows = this.visibleRows.value
    return rows.find((r) => r.name === this.selected.value) ?? rows[0] ?? null
  })

  /** Why the settings can't be changed now, or null */
  readonly settingsLockedReason: ReadonlySignal<string | null> = computed(() => {
    if (!this.deps.connected.value) return "Not connected"
    if (this.info.value === null) return "The project is not read yet"
    const readOnly = this.deps.readOnlyReason.value
    if (readOnly !== null) return `Read-only: ${readOnly}`
    if (this.deps.role.value === "viewer") return "Read-only: a viewer cannot change the project"
    if (!this.deps.supported.value) return OldHostNote
    return null
  })

  /** The saved application icon ("" when not set) */
  readonly projectIcon: ReadonlySignal<string> = computed(() => projectIconOf(this.info.value))

  /** Why the application icon can't be changed now, or null */
  readonly projectIconLockedReason: ReadonlySignal<string | null> = computed(
    () => this.settingsLockedReason.value ?? (this.deps.iconSupported.value ? null : OldHostIconNote)
  )

  /** Whether packages hold the fonts' finished atlases, for targets that don't say so themselves */
  readonly projectFontAtlases: ReadonlySignal<boolean> = computed(() => projectFontAtlasesOf(this.info.value))

  /** Why the project's stored font atlases can't be turned on or off now, or null */
  readonly fontAtlasesLockedReason: ReadonlySignal<string | null> = computed(
    () => this.settingsLockedReason.value ?? (this.deps.fontAtlasesSupported.value ? null : OldHostFontAtlasesNote)
  )

  /** Whether the host keeps an application icon for targets without their own */
  get hasProjectIcon(): boolean {
    return this.deps.iconSupported.value
  }

  get isRemote(): boolean {
    return this.deps.remote.value
  }

  /** A remote host that builds (the remoteBuild capability): the host runs n2build, this shows it. Its own gate may still be closed: the location's problem says so. */
  get buildsOnHost(): boolean {
    return this.deps.remote.value && (this.deps.remoteBuilds?.value ?? false)
  }

  /** Whether an archive can be asked for: on this machine always, on a remote host when it has the buildArtifacts capability */
  get offersArchive(): boolean {
    return !this.deps.remote.value || (this.buildsOnHost && (this.deps.remoteArtifacts?.value ?? false))
  }

  /** Whether the host's build files are offered: a remote host that builds and has the buildFiles capability */
  get offersFiles(): boolean {
    return this.buildsOnHost && (this.deps.remoteFiles?.value ?? false) && this.deps.build.files !== undefined
  }

  /** Asks the host what its builds left */
  async refreshFiles(): Promise<void> {
    if (!this.offersFiles || !this.deps.build.files || this.hostFilesBusy.value) return
    this.hostFilesBusy.value = true
    this.hostFilesError.value = null
    try {
      this.hostFiles.value = await this.deps.build.files()
    } catch (e) {
      this.hostFilesError.value = errorTextOf(e)
    } finally {
      this.hostFilesBusy.value = false
    }
  }

  /** Asks to delete one entry, or every entry but the newest ("all"); nothing is deleted until confirmDeleteNow() */
  askDelete(what: string): void {
    this.confirmDelete.value = what
  }

  cancelDelete(): void {
    this.confirmDelete.value = null
  }

  /** The ids a confirmation names: the entry, or all but the newest (the list is newest first) */
  idsToDelete(what: string): string[] {
    const files = this.hostFiles.value?.files ?? []
    return what === "all" ? files.slice(1).map((f) => f.id) : files.filter((f) => f.id === what).map((f) => f.id)
  }

  /** Deletes what was asked for on the host; the host says which went and which did not, and the list is replaced by its own */
  async confirmDeleteNow(): Promise<void> {
    const what = this.confirmDelete.value
    this.confirmDelete.value = null
    if (what === null || !this.offersFiles || !this.deps.build.deleteFiles || this.hostFilesBusy.value) return
    const ids = this.idsToDelete(what)
    if (ids.length === 0) return
    this.hostFilesBusy.value = true
    this.hostFilesError.value = null
    this.hostFilesNote.value = null
    try {
      const result = await this.deps.build.deleteFiles(ids)
      this.hostFiles.value = result.list
      this.hostFilesNote.value =
        `Deleted ${result.deleted.length} of ${ids.length}` +
        (result.failed.length > 0 ? `; not deleted: ${result.failed.map((f) => `${f.id} (${f.error})`).join(", ")}` : "")
    } catch (e) {
      this.hostFilesError.value = errorTextOf(e)
    } finally {
      this.hostFilesBusy.value = false
    }
  }

  /** The last build was on the remote host and made an archive that can be downloaded now */
  get canDownload(): boolean {
    const state = this.buildState.value
    return (
      this.buildsOnHost &&
      this.deps.build.download !== undefined &&
      !this.downloading.value &&
      state.status === "succeeded" &&
      Boolean(state.result?.archive)
    )
  }

  /** Whether the Build controls are shown: this machine builds, or a remote host that has the capability does */
  get showsBuildControls(): boolean {
    return !this.deps.remote.value || this.buildsOnHost
  }

  get picksImages(): boolean {
    return this.deps.listImages !== undefined
  }

  /** Reads the pictures again. A failure keeps the last list: the saved path still shows */
  async refreshImages(): Promise<void> {
    if (!this.deps.listImages) return
    try {
      this.images.value = await this.deps.listImages()
    } catch {
      // not connected, or a host that can't list: the picker offers what it had
    }
  }

  /** Reads the project and n2build's targets and follows the build; returns what stops it (the panel unmounting) */
  start(): () => void {
    if (this.disposer) return this.disposer
    if (!this.listening) {
      // window.build has no "off": the model listens once for its life (the panel keeps one model)
      this.listening = true
      this.deps.build.onUpdate((update) => this.onBuildUpdate(update))
      this.deps.build.onGame?.((state) => this.onGame(state))
    }
    this.buildState.value = this.deps.build.state()
    this.deps.build.game?.().then(
      (state) => this.onGame(state),
      () => undefined
    )
    this.followPolicy()
    const stop = effect(() => {
      this.deps.projectChangeCount.value
      if (!this.deps.connected.value) {
        this.reads++
        this.info.value = null
        this.loadError.value = null
        return
      }
      void this.refresh()
      if (this.deps.remote.value) void this.refreshReach()
    })
    void this.refreshTargets()
    this.disposer = () => {
      stop()
      this.disposer = null
    }
    return this.disposer
  }

  /** GetProjectInfo; the newest read wins */
  async refresh(): Promise<void> {
    const read = ++this.reads
    void this.refreshImages()
    try {
      const info = await this.deps.getProjectInfo()
      if (read !== this.reads) return
      if (this.info.value !== null && this.info.value.project.projectId !== info.project.projectId) {
        this.edits.value = {}
        this.iconError.value = null
        this.fontAtlasesError.value = null
        this.doctor.value = {}
        this.doctorErrors.value = {}
      }
      this.info.value = info
      this.loadError.value = null
    } catch (e) {
      if (read !== this.reads) return
      this.loadError.value = errorTextOf(e)
    }
  }

  /** n2build list (where n2build is, and its targets) */
  async refreshTargets(): Promise<void> {
    try {
      const list = await this.deps.build.list()
      this.location.value = list.location
      this.targets.value = list.targets
      this.listError.value = null
    } catch (e) {
      this.listError.value = errorTextOf(e)
    }
  }

  /** n2build doctor for a target (the remote case asks nothing: doctor checks this machine for this project) */
  async checkTarget(name: string): Promise<void> {
    if (!this.showsBuildControls) return
    this.doctor.value = { ...this.doctor.value, [name]: null }
    const { [name]: _old, ...errors } = this.doctorErrors.value
    this.doctorErrors.value = errors
    try {
      const report = await this.deps.build.doctor(name)
      this.doctor.value = { ...this.doctor.value, [name]: report }
    } catch (e) {
      const { [name]: _pending, ...reports } = this.doctor.value
      this.doctor.value = reports
      this.doctorErrors.value = { ...this.doctorErrors.value, [name]: errorTextOf(e) }
    }
  }

  select(name: string): void {
    this.selected.value = name
  }

  // ---- settings

  savedOf(name: string): JsonObject {
    const s = this.saved.value[name]
    return isObject(s) ? s : {}
  }

  textOf(name: string, field: BuildField): string {
    return this.edits.value[name]?.[field] ?? savedText(this.savedOf(name), field)
  }

  setEdit(name: string, field: BuildField, text: string): void {
    this.edits.value = { ...this.edits.value, [name]: { ...(this.edits.value[name] ?? {}), [field]: text } }
  }

  built(name: string): BuiltPatch {
    return buildPatch(this.savedOf(name), this.edits.value[name] ?? {})
  }

  isDirty(name: string): boolean {
    return this.built(name).changed.length > 0
  }

  revert(name: string): void {
    const { [name]: _edits, ...rest } = this.edits.value
    this.edits.value = rest
    this.applyError.value = null
  }

  /** SetBuildTargets with this target's minimal patch; the edits are kept when the host refuses */
  async apply(name: string): Promise<boolean> {
    if (this.applying.value || this.settingsLockedReason.value !== null) return false
    const built = this.built(name)
    if (built.patch === null || Object.keys(built.errors).length > 0) return false
    this.applying.value = true
    this.applyError.value = null
    try {
      const info = await this.deps.setBuildTargets({ [name]: built.patch })
      this.info.value = info
      this.revert(name)
      return true
    } catch (e) {
      this.applyError.value = errorTextOf(e)
      return false
    } finally {
      this.applying.value = false
    }
  }

  /** Turns a target on or off (enabled), at once */
  async setEnabled(name: string, enabled: boolean): Promise<boolean> {
    if (this.applying.value || this.settingsLockedReason.value !== null) return false
    this.applying.value = true
    this.applyError.value = null
    try {
      // On is the default: the key is removed rather than written as true
      this.info.value = await this.deps.setBuildTargets({ [name]: { enabled: enabled ? null : false } })
      return true
    } catch (e) {
      this.applyError.value = errorTextOf(e)
      return false
    } finally {
      this.applying.value = false
    }
  }

  /** SetBuildSettings with the stored font atlases on or off, at once. On is the default: the key is removed */
  async setProjectFontAtlases(stored: boolean): Promise<boolean> {
    if (this.applying.value || this.fontAtlasesLockedReason.value !== null) return false
    this.applying.value = true
    this.fontAtlasesError.value = null
    try {
      this.info.value = await this.deps.setBuildSettings({ fontAtlases: stored ? null : false })
      return true
    } catch (e) {
      this.fontAtlasesError.value = errorTextOf(e)
      return false
    } finally {
      this.applying.value = false
    }
  }

  /** SetBuildSettings with the application icon, at once ("" removes it) */
  async setProjectIcon(path: string): Promise<boolean> {
    if (this.applying.value || this.projectIconLockedReason.value !== null) return false
    const error = fieldError("icon", path)
    if (error) {
      this.iconError.value = error
      return false
    }
    this.applying.value = true
    this.iconError.value = null
    try {
      this.info.value = await this.deps.setBuildSettings({ icon: fieldValue("icon", path) })
      return true
    } catch (e) {
      this.iconError.value = errorTextOf(e)
      return false
    } finally {
      this.applying.value = false
    }
  }

  // ---- building

  /** Why this target can't be built from here now, or null */
  buildBlockedReason(name: string): string | null {
    if (!this.showsBuildControls) return RemoteBuildNote
    const location = this.location.value
    if (location === null) return this.listError.value ?? "Looking for n2build..."
    if (location.problem !== null) return location.problem
    const row = this.rows.value.find((r) => r.name === name)
    if (!row || !row.known) return `n2build ${this.buildsOnHost ? "on the host" : "on this machine"} has no ${name} target`
    if (!row.buildableHere) return `${row.displayName} builds on ${row.hostSystems.join(", ") || "another system"} only`
    if (this.isDirty(name)) return UnappliedNote
    if (this.buildState.value.status === "running") return "A build is running"
    return null
  }

  /** Whether Build and Run is shown: this machine builds, or a remote host that builds (its reason says when it can't) */
  get showsRun(): boolean {
    return this.showsBuildControls
  }

  /**
   * Why this target can't be built and run from here now, or null. On a remote host only the web target is, by a host
   * that serves (buildServe) and an editor connected through ssh, which reaches the game with a second forward.
   */
  runBlockedReason(name: string): string | null {
    const blocked = this.buildBlockedReason(name)
    if (blocked !== null || !this.buildsOnHost) return blocked
    if (name !== ServedTarget) return NativeRunReason
    return serveRefusal({
      buildServe: this.deps.remoteServe?.value ?? false,
      ssh: !(this.deps.remoteDirect?.value ?? false),
      portForward: this.deps.remotePortForward?.value ?? false,
      reach: this.effectiveReach,
    })
  }

  /** Reach the game is offered: a remote host that builds and serves, and an editor that keeps the choice */
  get offersReach(): boolean {
    return this.buildsOnHost && (this.deps.remoteServe?.value ?? false) && this.deps.build.setGameReach !== undefined
  }

  /** The choice for this remote: the remembered one, else the one it starts with */
  get effectiveReach(): GameReach {
    return (
      this.reach.value ??
      defaultGameReach({ ssh: !(this.deps.remoteDirect?.value ?? false), portForward: this.deps.remotePortForward?.value ?? false })
    )
  }

  /** Why a choice of Reach the game cannot work on this connection, or null */
  reachRefusal(reach: GameReach): string | null {
    if (reach === "editor") return (this.deps.remotePortForward?.value ?? false) ? null : "This host lacks the portForward capability (protocol 1.43.0)"
    return (this.deps.remoteDirect?.value ?? false) ? "Needs an ssh connection: this editor is connected at the host's own address" : null
  }

  async refreshReach(): Promise<void> {
    const read = this.deps.build.gameReach
    if (!read) return
    try {
      this.reach.value = await read()
    } catch {
      this.reach.value = null
    }
  }

  /** Chooses how this remote reaches the game; a game being served moves to it at once */
  async setReach(reach: GameReach): Promise<void> {
    const set = this.deps.build.setGameReach
    if (!set) return
    this.reachError.value = null
    try {
      this.reach.value = await set(reach)
    } catch (e) {
      this.reachError.value = errorTextOf(e)
    }
  }

  /** The remote host serves the game this editor started (the build runs while it does) */
  get servesOnHost(): boolean {
    const state = this.buildState.value
    return this.buildsOnHost && state.status === "running" && state.request?.run === true
  }

  private onGame(state: GameForwardState): void {
    this.game.value = state
    if (state.status !== "open") this.gameCopied.value = false
  }

  /** Opens the served game in the system browser (the main process has the address) */
  async openGame(): Promise<void> {
    await this.gameAction(async () => this.deps.build.openGame?.())
  }

  async copyGameAddress(): Promise<void> {
    await this.gameAction(async () => {
      await this.deps.build.copyGameAddress?.()
      this.gameCopied.value = true
    })
  }

  /** Opens the forward again after it was lost */
  async reconnectGame(): Promise<void> {
    await this.gameAction(async () => {
      const state = await this.deps.build.reconnectGame?.()
      if (state) this.onGame(state)
    })
  }

  private async gameAction(action: () => Promise<unknown>): Promise<void> {
    this.gameError.value = null
    try {
      await action()
    } catch (e) {
      this.gameError.value = errorTextOf(e)
    }
  }

  async build(name: string, run: boolean): Promise<void> {
    if ((run ? this.runBlockedReason(name) : this.buildBlockedReason(name)) !== null) return
    this.gameError.value = null
    const request: BuildRequest = { target: name, run }
    if (this.config.value !== "") request.config = this.config.value
    if (!run && this.archive.value !== "" && this.offersArchive) request.archive = this.archive.value
    if (!run && this.openFolder.value) request.openFolder = true
    if (this.rebuildEngine.value && this.offersRebuildEngine) request.rebuildEngine = true
    this.startError.value = null
    try {
      this.buildState.value = await this.deps.build.start(request)
      // Used up by the build that took it; a refused start keeps it for the next try
      if (request.rebuildEngine) this.rebuildEngine.value = false
    } catch (e) {
      this.startError.value = errorTextOf(e)
    }
  }

  /** "Download archive": the main process asks where to save it (a native dialog) and reads it from the host */
  async download(): Promise<void> {
    if (!this.canDownload || !this.deps.build.download) return
    this.downloading.value = true
    this.downloadError.value = null
    this.downloaded.value = null
    try {
      this.downloaded.value = (await this.deps.build.download()).saved
    } catch (e) {
      this.downloadError.value = errorTextOf(e)
    } finally {
      this.downloading.value = false
    }
  }

  /** Rebuild engine is offered for builds on this machine only (a remote host's BuildStart has no field for it) */
  get offersRebuildEngine(): boolean {
    return !this.deps.remote.value
  }

  /** For the next build only; not remembered */
  setRebuildEngine(on: boolean): void {
    this.rebuildEngine.value = on && this.offersRebuildEngine
  }

  /** Remembered at once; it applies to the builds started from now on */
  setOpenFolder(on: boolean): void {
    this.openFolder.value = on
    this.deps.prefs.set(OpenFolderAfterBuildPref, on, { immediate: true })
  }

  /** Whether the panel offers the owner's settings for AI agent builds: a remote host that builds, and a policy to change */
  get showsAgentPolicy(): boolean {
    return this.buildsOnHost && this.deps.policy !== undefined
  }

  private policyListening = false

  private followPolicy(): void {
    const policy = this.deps.policy
    if (!policy) return
    if (!this.policyListening) {
      this.policyListening = true
      policy.onPolicy((state) => (this.agentPolicy.value = state))
    }
    policy.policy().then(
      (state) => (this.agentPolicy.value = state),
      (e) => (this.policyError.value = errorTextOf(e))
    )
  }

  /** "Let an AI agent build without asking each time": the owner's setting, kept; also restores what was revoked */
  async setAgentsMayBuild(on: boolean): Promise<void> {
    await this.changePolicy({ adminsMayBuild: on })
  }

  /** The owner restores agent builds after "Deny and stop agent builds" */
  async restoreAgentBuilds(): Promise<void> {
    await this.changePolicy({ revoked: false })
  }

  private async changePolicy(patch: { adminsMayBuild?: boolean; revoked?: false }): Promise<void> {
    if (!this.deps.policy) return
    this.policyError.value = null
    try {
      this.agentPolicy.value = await this.deps.policy.setPolicy(patch)
    } catch (e) {
      this.policyError.value = errorTextOf(e)
    }
  }

  async cancel(): Promise<void> {
    try {
      this.buildState.value = await this.deps.build.cancel()
    } catch (e) {
      this.startError.value = errorTextOf(e)
    }
  }

  /** An update from the main process: a new build starts a new log; its lines are appended, the oldest dropped */
  onBuildUpdate(update: BuildUpdate): void {
    const previous = this.buildState.value
    this.buildState.value = update.state
    let lines = update.state.id !== previous.id ? [] : [...this.log.value]
    for (const event of update.events) {
      const line = logLineOf(event)
      if (line) lines.push(line)
    }
    // The end of a build without a result line (cancelled, or n2build died), said once: when it stops running
    const ended = update.state.status !== "running" && (previous.status === "running" || update.state.id !== previous.id)
    if (ended && update.state.status !== "idle" && !update.state.result) {
      lines.push({ kind: "result", text: update.state.status === "cancelled" ? "Cancelled" : `Failed: ${update.state.message ?? "n2build ended"}` })
    }
    if (lines.length > MaxLogLines) lines = lines.slice(lines.length - MaxLogLines)
    if (update.state.id !== previous.id || update.events.length > 0 || lines.length !== this.log.value.length) this.log.value = lines
  }
}
