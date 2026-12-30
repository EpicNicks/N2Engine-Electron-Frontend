// The editor's state, as signals the panels read, and the actions that change it. No DOM: it is given the page's
// API (window.engine, window.host, window.project) or a fake, so it is unit tested in Node.
import { Signal, batch, computed, signal } from "@preact/signals-core"
import { ClientStats } from "./client-stats"
import type {
  CreateProjectResult,
  DirectRemoteSettings,
  EngineApi,
  HostApi,
  HostLocation,
  HostState,
  OpenProjectResult,
  PinInspection,
  ProjectApi,
  RemoteApi,
  RemoteSettings,
  ServerInfo,
} from "../shared/api"
import type { EditResultResponse, EditorEvent, SceneInfoResponse } from "../protocol/protocol.generated"
import { EmptyHistoryStatus, HistoryStatus, historyStatusOf, hostHasFlushAutosave } from "../protocol/edit-history"
import { ExtensionOutputLog } from "../protocol/extension-output"
import {
  PrefabStage,
  PrefabStageCapability,
  PrefabStageContextCapability,
  PrefabStageMode,
} from "../protocol/prefab-stage"
import { PluginsCapability } from "../protocol/plugins"
import { PluginStoreCapability } from "../protocol/plugin-store"
import type { PluginsInfo } from "../protocol/protocol.generated"
import {
  AssetsChangedEvent,
  SceneChange,
  hasUnsavedChanges,
  mergeSceneChange,
  parseStateEvent,
  sceneChangeOf,
} from "../protocol/editor-events"
import { errorCodeOf, errorTextOf } from "../shared/api"
import { AutosaveChoice, describeAutosave, sceneKey, shouldOfferAutosave } from "./autosave"
import { ConsoleStore, ConsoleStoreOptions, FilterDebounceMs } from "./console-store"
import { basename, normalizeScenePath, scenePathProblem } from "./paths"
import {
  BusyRetryState,
  ConnectRetryOptions,
  GiveUpAfterMilliseconds,
  backoffDelayMilliseconds,
} from "./connect-retry"

/** Questions the store asks the user (the page's dialogs; a fake in tests) */
export interface Dialogs {
  /** A line of text; null when cancelled */
  prompt(title: string, value: string): Promise<string | null>
  /** Whether the user agreed */
  confirm(message: string, okLabel: string): Promise<boolean>
  /** What to do with unsaved changes before something discards them: save them, drop them, or not go on */
  unsaved(message: string, discardLabel: string): Promise<UnsavedChoice>
  /** What to do with the autosave a crash left (the message says which scene, when and how large): see autosave.ts */
  autosave(message: string): Promise<AutosaveChoice>
  /** Closes the autosave question if one is on screen, as "decide later" (the connection it was about is gone) */
  dismissAutosave(): void
}

export type UnsavedChoice = "save" | "discard" | "cancel"

/** Why a host started with --read-only can't be edited (the reason shown next to a disabled write) */
export const HostReadOnlyReason = "the host is read-only (started with --read-only)"

/** Why a viewer (protocol 1.12 role) can't change anything or play: the host refuses it, so the editor doesn't offer it */
export const ViewerReason = "you are signed in as a viewer, who can look but not change anything or play"

/** The roles a protocol 1.12 host gives a connection; a host that predates them answers none, and is treated as admin */
export type HostRole = "admin" | "editor" | "viewer"

/** The parts of the page's API the store uses */
/** One assetsChanged event that lists the paths of both (each path once, in the order first seen) */
export function mergeAssetsChanges(first: AssetsChangedEvent | null, next: AssetsChangedEvent): AssetsChangedEvent {
  if (!first) return next
  const union = (a: string[], b: string[]) => [...new Set([...a, ...b])]
  return {
    kind: "assetsChanged",
    added: union(first.added, next.added),
    removed: union(first.removed, next.removed),
    modified: union(first.modified, next.modified),
  }
}

export interface StoreApi {
  engine: Pick<
    EngineApi,
    | "isConnected"
    | "serverInfo"
    | "onConnectionChange"
    | "pollEvents"
    | "getOpenScene"
    | "openScene"
    | "newScene"
    | "saveSceneToFile"
    | "getHistory"
    | "getAutosave"
    | "restoreAutosave"
    | "discardAutosave"
  > &
    // The prefab stage (protocol 1.26.0): a host without the capability is never asked
    Partial<Pick<EngineApi, "openPrefabStage" | "setPrefabStageMode" | "savePrefabStage" | "closePrefabStage" | "getPrefabStage">> &
    // Native plugins (protocol 1.37.0): a host without the capability is never asked
    Partial<Pick<EngineApi, "getPlugins">> &
    // Protocol 1.52.0: an older host is never asked
    Partial<Pick<EngineApi, "flushAutosave">>
  host: HostApi
  /** Remote engine mode (window.remote) */
  remote: RemoteApi
  project: Pick<
    ProjectApi,
    | "openDialog"
    | "openRecent"
    | "openFolder"
    | "pickNewFolder"
    | "create"
    | "getRecent"
    | "removeRecent"
    | "close"
    | "enableExtensions"
    | "forgetExtensionTrust"
  > &
    Partial<Pick<ProjectApi, "reviewPluginTrust">>
  dialogs: Dialogs
}

/** Why Create New Project is unavailable, or null when it is available */
export function createUnavailableReason(location: HostLocation | null): string | null {
  if (!location || location.path === null || location.problem !== null) return "N2EditorHost isn't set"
  if (location.canCreate === false) {
    return "This N2EditorHost can't create projects: it is older than engine #90 (it has no --create)"
  }
  return null
}

/** A remote connect the host answered busy, kept to be tried again */
interface BusyJob {
  action: () => Promise<string>
  after?: () => Promise<void>
  startedAt: number
  attempt: number
  timer: unknown
}

/** The scene a restart of the host brings back */
interface KeptScene {
  /** Its file (res://); "" for one without a file */
  path: string
  name: string
  /** Its unsaved changes are in the autosave */
  unsaved: boolean
}

export type View = "welcome" | "editor"

/** Which way the welcome screen opens an engine: launching a local N2EditorHost, or connecting to a remote one */
export type WelcomeMode = "local" | "remote"

/** A short description of the host's state, for the toolbar */
export function describeHost(host: HostState, connected: boolean): string {
  if (host.mode === "remote") {
    if (host.direct) {
      switch (host.status) {
        case "starting":
          return "Connecting to the remote host..."
        case "running":
          return connected ? "Connected (remote)" : "Disconnected from the remote host"
        case "failed":
          return "The remote connection failed"
        default:
          return "Not connected"
      }
    }
    switch (host.status) {
      case "starting":
        return "Opening the SSH tunnel..."
      case "running":
        // The tunnel is up but the remote host dropped the connection (it ended, or the editor session did)
        return connected ? "Connected (remote)" : "Disconnected from the remote host"
      case "exited":
        return "The SSH tunnel ended"
      case "failed":
        return "The SSH tunnel failed"
      default:
        return "Not connected"
    }
  }
  switch (host.status) {
    case "starting":
      return "Starting the editor host..."
    case "running":
      return connected ? "Connected" : "Connecting..."
    case "exited":
      return "The editor host exited"
    case "failed":
      return "The editor host failed"
    default:
      return "Editor host stopped"
  }
}

/** EditorStore.panelRequest */
export interface PanelRequest {
  /** The panel's registry id ("projectSettings") */
  id: string
  /** A section of that panel to pick (Project Settings: "network"); absent: as it was */
  section?: string
  seq: number
  /** The editor has shown the panel (EditorStore.markPanelRequestOpened) */
  opened: boolean
}

export class EditorStore {
  /** The open project's folder; null on the welcome screen */
  readonly projectPath = signal<string | null>(null)
  readonly projectName = computed(() => (this.projectPath.value ? basename(this.projectPath.value) : ""))
  readonly view = computed<View>(() => (this.projectPath.value ? "editor" : "welcome"))

  readonly recent = signal<readonly string[]>([])
  /** The welcome screen's mode (not remembered between runs) */
  readonly welcomeMode = signal<WelcomeMode>("local")
  /** Recently used remote engines (no tokens), newest first */
  readonly recentRemotes = signal<readonly RemoteSettings[]>([])
  /**
   * The editor is connected to a remote engine through an SSH tunnel: no project picker, no Start, Stop or Restart
   * (the host isn't the editor's), and no play mode (it needs a local host)
   */
  readonly remote = computed(() => this.host.value.mode === "remote")
  readonly host: Signal<HostState>
  readonly hostLocation = signal<HostLocation | null>(null)
  /**
   * The open local project's editor extensions and the trust the user gave its folder (null for a remote engine, with
   * no project, and for a project with no .lua file in editor/). The main process decides the host's
   * --editor-extensions from it; here it only shows (the banner, the Extensions section).
   */
  readonly extensionTrust = computed(() => this.host.value.extensionTrust ?? null)
  /**
   * The native plugins the open local project lists and the answer about them (null for a remote engine, with no
   * project and for a project that lists none). The main process decides the hosts' --allow-plugins; here it only shows.
   */
  readonly pluginTrust = computed(() => this.host.value.pluginTrust ?? null)
  /** The connected host's GetPlugins answer (protocol 1.37.0); null until read, and without the capability */
  readonly hostPlugins = signal<PluginsInfo | null>(null)
  /** The connected host has native plugins (Hello's plugins capability) */
  readonly pluginsSupported = computed(
    () => this.serverInfo.value?.capabilities.includes(PluginsCapability) === true
  )
  /** The connected host can add and remove its project's plugins when it was started for it (Hello's pluginStore capability) */
  readonly pluginStoreSupported = computed(() => this.serverInfo.value?.capabilities.includes(PluginStoreCapability) === true)
  readonly connected = signal(false)
  /**
   * The remote host answered a connect with busy (another session holds it) and the editor is waiting to try again,
   * trying, or has given up; null when it isn't (see connectDirect, cancelBusyRetry, retryBusyNow)
   */
  readonly busyRetry = signal<BusyRetryState | null>(null)
  /**
   * The editor had a remote session open and the host has closed the connection (a network drop, or another session
   * took the host over: the host sends nothing before it closes, so the two can't be told apart). Not retried by
   * itself: reconnecting would take the host back from whoever took it.
   */
  readonly remoteConnectionLost = computed(
    () =>
      this.host.value.mode === "remote" &&
      this.host.value.status === "running" &&
      this.projectPath.value !== null &&
      !this.connected.value
  )
  readonly serverInfo = signal<ServerInfo | null>(null)
  readonly hostSummary = computed(() => describeHost(this.host.value, this.connected.value))
  /** Why Create New Project is unavailable, or null */
  readonly createUnavailable = computed(() => createUnavailableReason(this.hostLocation.value))

  /** What the editor is doing right now ("Opening project..."), or null */
  readonly busy = signal<string | null>(null)
  /** The last action's failure, until dismissed or the next action */
  readonly error = signal<string | null>(null)

  /**
   * The scene the host has loaded (GetOpenScene), kept current by sceneChanged events; null when not connected, with
   * no scene, or with a host older than protocol 1.3
   */
  readonly scene = signal<SceneInfoResponse | null>(null)
  /** The loaded scene has unsaved changes: its revision isn't the one it was saved at */
  readonly sceneDirty = computed(() => {
    const scene = this.scene.value
    return scene !== null && hasUnsavedChanges(scene)
  })
  /**
   * The open prefab stage (protocol 1.26.0), or null: while it is open the host's loaded scene (scene, the hierarchy,
   * the history) is the stage's, and the scene it parked comes back when it closes
   */
  readonly prefabStage = signal<PrefabStage | null>(null)
  /** The host has the prefab stage (Hello's prefabStage capability) */
  readonly prefabStageAvailable = computed(
    () => this.serverInfo.value?.capabilities.includes(PrefabStageCapability) === true
  )
  /** The host draws the In Scene mode (Hello's prefabStageContext capability) */
  readonly prefabStageContextAvailable = computed(
    () => this.serverInfo.value?.capabilities.includes(PrefabStageContextCapability) === true
  )
  /** The mode the last stage was opened or switched to: the next one opens in it */
  readonly lastStageMode = signal<PrefabStageMode>("isolated")
  /** The loaded scene's name for the toolbar, with a * after it when it has unsaved changes; "" with none */
  readonly sceneLabel = computed(() => {
    const scene = this.scene.value
    if (!scene) return ""
    return (scene.name || "Untitled") + (this.sceneDirty.value ? " *" : "")
  })
  /**
   * What the Edit menu shows: whether Undo and Redo can run and their steps' labels, kept current by historyChanged
   * events (and GetHistory on connecting, after missed events and around an undo). Nothing to undo when not connected.
   */
  readonly history = signal<HistoryStatus>(EmptyHistoryStatus)
  /**
   * The scene (sceneKey) whose autosave the user put off ("Decide later") or couldn't restore: it is offered again by
   * Edit > Recover autosave..., and in spite of the scene's unsaved changes. null when none.
   */
  readonly autosaveDeferred = signal<string | null>(null)
  /** An autosave decision is outstanding for the loaded scene: the Edit menu offers to recover it */
  readonly autosaveOutstanding = computed(() => {
    const scene = this.scene.value
    return scene !== null && this.autosaveDeferred.value === sceneKey(scene)
  })
  /**
   * Why the scene is a play session, not an editable one (the host refuses Undo, Redo and edits then); null while it
   * is edited. The play controller sets it (setPlayMode) for as long as a game starts or runs.
   */
  readonly playMode = signal<string | null>(null)
  /** A command was refused with the readOnly code on this connection (the host is read-only whatever its ServerInfo said) */
  private readonly deniedAsReadOnly = signal(false)
  /** The host was started with --read-only (protocol 1.11 ServerInfo.readOnly; a 1.10 host never is) and refuses every write */
  private readonly hostReadOnlyFlag = computed(() => this.serverInfo.value?.readOnly === true || this.deniedAsReadOnly.value)
  /** The user the host gave this connection (protocol 1.12); "" for a host without a tokens file or an older one */
  readonly hostUser = computed(() => this.serverInfo.value?.user ?? "")
  /**
   * The role the host gave this connection. A host that answers none (before 1.12, or without a tokens file) lets the
   * token do anything, so it counts as admin; a role this editor doesn't know is treated as a viewer, the safe side
   * (the host enforces its own, this only decides what is offered).
   */
  readonly hostRole = computed<HostRole | null>(() => {
    const info = this.serverInfo.value
    if (info === null) return null
    if (info.role === "" || info.role === "admin") return "admin"
    return info.role === "editor" ? "editor" : "viewer"
  })
  /** Why nothing can be written to this host (it is read-only, or the user is a viewer), or null */
  readonly hostReadOnlyReason = computed<string | null>(() =>
    this.hostReadOnlyFlag.value ? HostReadOnlyReason : this.hostRole.value === "viewer" ? ViewerReason : null
  )
  /** The host refuses every write: it is read-only, or the user is a viewer (the same guard, so Play is off too) */
  readonly hostReadOnly = computed(() => this.hostReadOnlyReason.value !== null)
  /**
   * Why nothing can be written now (a play session, or a read-only host); null when it can. THE guard for every write
   * affordance: the panels read this (or canWrite) rather than playMode, so a new write is disabled with the others.
   */
  readonly readOnlyReason = computed<string | null>(
    () => this.playMode.value ?? this.hostReadOnlyReason.value
  )
  /** Nothing is refusing writes: not a play session and not a read-only host */
  readonly canWrite = computed(() => this.readOnlyReason.value === null)
  /** The scene can be edited now: connected, with a scene, nothing busy and able to write (Undo and Redo need it) */
  readonly canEdit = computed(
    () => this.connected.value && this.scene.value !== null && this.busy.value === null && this.canWrite.value
  )
  /** The last assetsChanged event, and how many arrived (panels refetch their listings when it changes) */
  readonly lastAssetsChange = signal<AssetsChangedEvent | null>(null)
  readonly assetsChangeCount = signal(0)
  /**
   * How many frameChanged events arrived (protocol 1.7.0: what the viewport would show changed): the viewport asks for
   * a frame again when it changes. Events missed count too.
   */
  readonly frameChangeCount = signal(0)
  /**
   * How many sceneChanged events the host itself flagged full (another scene was loaded, or a snapshot restored). A
   * full change of lastSceneChange can also be a change too big to list: only this counts a replacement.
   */
  readonly sceneReplacedCount = signal(0)
  /**
   * What the scene's latest change touched, for panels that show its objects (the hierarchy, the inspector): they
   * react to sceneChangeCount changing, then read this. full: refetch everything (another scene was loaded, a change
   * too big to list, events were missed, or the connection changed), else refetch just entityIds with GetEntity, and
   * GetHierarchy when scene.revision moved. One change covers one poll's events (several arriving together are
   * merged); it is null before the first. A save changes no object and is no change.
   */
  readonly lastSceneChange = signal<SceneChange | null>(null)
  readonly sceneChangeCount = signal(0)
  /**
   * A panel some other panel asked to show (the inspector's network nudge opens Project Settings at Network): the editor
   * opens the panel, and the panel picks `section` when it has sections. `seq` tells one request from the next.
   */
  readonly panelRequest = signal<PanelRequest | null>(null)
  /** How many projectChanged events arrived (project.n2proj was saved: refetch GetProjectInfo) */
  readonly projectChangeCount = signal(0)
  /**
   * The uiRevision of the latest extensionsChanged event (protocol 1.14.0), null until one arrives on this connection,
   * and how many arrived: code that shows the host's editor extensions refetches when either changes. Nothing in the
   * editor shows them yet.
   */
  readonly extensionsUiRevision = signal<number | null>(null)
  readonly extensionsChangeCount = signal(0)
  /**
   * What the host's editor extensions wrote with Editor.Log (extensionOutput events, protocol 1.15.0, Admin-only so
   * an editor or viewer role gets none): a bounded log to subscribe to, emptied when a connection is made. The text
   * is untrusted: show it as text only. Nothing in the editor shows it yet.
   */
  readonly extensionOutput = new ExtensionOutputLog()

  readonly console: ConsoleStore
  /** Counts scene fetches, so a slow answer can't replace a newer one */
  private sceneFetches = 0
  /** Counts GetPrefabStage reads and stage answers, so an older one can't replace a newer one */
  private stageFetches = 0
  /** Counts GetPlugins reads and connections, so an answer for an earlier host is dropped */
  private pluginReads = 0
  /** GetOpenScene calls still waiting for an answer */
  private sceneFetchesInFlight = 0
  /** Events were missed and the poll's own events haven't been applied yet: their change is everything */
  private sceneMissed = false
  /** The newest scene revision any sceneChanged event named on this connection; null when none (or unreliable) */
  private lastSeenRevision: number | null = null
  /** Counts history events and reads, so a slow GetHistory can't replace what a newer event said */
  private historyReads = 0
  /** Counts connections, so an answer or a question for an earlier one is dropped */
  private connections = 0
  /** The scene whose autosave GetAutosave was last answered for on this connection (sceneKey); null when none */
  private autosaveAsked: string | null = null
  /** The connection (this.connections) an autosave question is being asked on: no second one meanwhile; null when none */
  private autosaveAsking: number | null = null

  /** The connect attempt that was answered busy and is being retried (holds its closure, so its token, until it ends) */
  private busyJob: BusyJob | null = null
  /** Bumped when a retry is started or cancelled, so an attempt still in flight from an earlier one is ignored */
  private busyGeneration = 0
  private readonly retryTimers: NonNullable<ConnectRetryOptions["timers"]>
  private readonly retryNow: () => number
  private readonly retryRandom: () => number
  private readonly giveUpAfterMs: number

  constructor(
    private readonly api: StoreApi,
    consoleOptions: ConsoleStoreOptions = {},
    retry: ConnectRetryOptions = {},
    readonly clientStats: ClientStats = new ClientStats()
  ) {
    this.retryTimers = retry.timers ?? {
      setTimeout: (callback, ms) => setTimeout(callback, ms),
      clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    }
    this.retryNow = retry.now ?? (() => Date.now())
    this.retryRandom = retry.random ?? Math.random
    this.giveUpAfterMs = retry.giveUpAfterMs ?? GiveUpAfterMilliseconds
    this.host = signal(api.host.state())
    this.console = new ConsoleStore(async (epoch, afterSeq, maxEvents) => {
      const request = this.clientStats.beginEventPoll()
      const answer = await api.engine.pollEvents(epoch, afterSeq, maxEvents)
      this.clientStats.eventPollReceived(request)
      return answer
    }, {
      filterDelayMs: FilterDebounceMs,
      ...consoleOptions,
      onEvents: (events) => {
        this.onEvents(events)
        consoleOptions.onEvents?.(events)
      },
      // Events were dropped, or another host's log began: what they carried may have been missed
      onMissedEvents: () => {
        batch(() => {
          // Panels refetch on these counters, and a missed assetsChanged or projectChanged can't be told apart
          this.assetsChangeCount.value++
          this.projectChangeCount.value++
          this.frameChangeCount.value++
          this.extensionsChangeCount.value++ // a missed extensionsChanged: the Tools menu is fetched again
          // The events of this same poll come next and must not narrow this to their ids: onEvents sees the flag
          this.sceneMissed = true
          this.lastSeenRevision = null // another host's revisions can't be compared with these
          this.recordSceneChange({ full: true, entityIds: [] })
        })
        void this.refreshScene()
        void this.refreshHistory() // a historyChanged may have been among them
        consoleOptions.onMissedEvents?.()
      },
    })
    api.host.onStateChange((state) => this.onHostState(state))
    api.engine.onConnectionChange((connected) => this.onConnection(connected))
    if (api.engine.isConnected()) this.onConnection(true)
  }

  /** Loads what the welcome screen shows: recent projects and where the host is */
  async load(): Promise<void> {
    await Promise.all([this.refreshRecent(), this.refreshRecentRemotes(), this.refreshHostLocation()])
  }

  async refreshRecentRemotes(): Promise<void> {
    try {
      this.recentRemotes.value = await this.api.remote.getRecent()
    } catch (e) {
      console.error("Failed to read recent remotes:", e)
    }
  }

  /**
   * Connects to a remote engine: the main process opens the SSH tunnel and says Hello with the token, which goes no
   * further (it isn't kept here, saved or logged). The editor shows once connected; a failure is shown as the error.
   */
  async connectRemote(settings: RemoteSettings, token: string): Promise<void> {
    await this.connecting(
      () => this.api.remote.connect(settings, token),
      () => this.refreshRecentRemotes()
    )
  }

  /**
   * Connects to a remote engine at its address (TLS pinned by the fingerprint in settings, see DirectRemoteSettings).
   * The token goes to the main process and no further. Resolves true once connected.
   */
  async connectDirect(settings: DirectRemoteSettings, token: string): Promise<boolean> {
    return this.connecting(() => this.api.remote.connectDirect(settings, token))
  }

  /**
   * Runs a remote connect. A host that answers busy (ErrorCoded busy: another session holds it) is retried with a
   * capped exponential backoff, for GiveUpAfterMilliseconds; any other failure (a wrong token, a pin that doesn't
   * match, an unreachable host) is shown once and never retried. The retry reuses action, which holds the same
   * settings and token, and is kept in memory only until the connect succeeds, fails otherwise, is cancelled or the
   * connect screen goes away.
   */
  private async connecting(action: () => Promise<string>, after?: () => Promise<void>): Promise<boolean> {
    this.cancelBusyRetry()
    return this.tryConnect({ action, after, startedAt: this.retryNow(), attempt: 0, timer: null })
  }

  private async tryConnect(job: BusyJob): Promise<boolean> {
    const generation = this.busyGeneration
    let busyAnswer = false
    const name = await this.run("Connecting to the remote engine...", job.action, (e) => {
      if (errorCodeOf(e) !== "busy") return false
      busyAnswer = true
      if (generation === this.busyGeneration) this.waitToRetry(job, errorTextOf(e))
      return true
    })
    if (generation !== this.busyGeneration) {
      // Cancelled while this attempt was in flight: one that got in anyway is closed again
      if (name !== undefined) void this.api.project.close().catch(() => undefined)
      return false
    }
    if (name === undefined) {
      if (!busyAnswer) this.dropBusyJob() // failed some other way: shown as the error, not retried
      return false
    }
    this.dropBusyJob()
    this.projectPath.value = name
    await job.after?.()
    return true
  }

  /** Schedules the next try of a connect the host answered busy, or gives up when the time is used */
  private waitToRetry(job: BusyJob, message: string): void {
    this.busyJob = job
    const delayMs = backoffDelayMilliseconds(job.attempt, this.retryRandom)
    job.attempt++
    if (this.retryNow() + delayMs - job.startedAt > this.giveUpAfterMs) {
      this.busyRetry.value = { phase: "gaveUp", message, attempt: job.attempt }
      return
    }
    this.busyRetry.value = { phase: "waiting", message, attempt: job.attempt, delayMs }
    job.timer = this.retryTimers.setTimeout(() => {
      job.timer = null
      this.busyRetry.value = { phase: "trying", message, attempt: job.attempt }
      void this.tryConnect(job)
    }, delayMs)
  }

  /** The Retry button after giving up: the same connect, with a fresh time limit */
  retryBusyNow(): void {
    const job = this.busyJob
    if (!job || this.busyRetry.value?.phase !== "gaveUp") return
    const message = this.busyRetry.value.message
    job.startedAt = this.retryNow()
    job.attempt = 0
    this.busyRetry.value = { phase: "trying", message, attempt: 0 }
    void this.tryConnect(job)
  }

  /** Stops retrying a busy host and forgets the connect, token included; nothing else changes */
  cancelBusyRetry(): void {
    this.busyGeneration++
    this.dropBusyJob()
  }

  private dropBusyJob(): void {
    const job = this.busyJob
    if (job?.timer != null) this.retryTimers.clearTimeout(job.timer)
    this.busyJob = null
    this.busyRetry.value = null
  }

  /**
   * After the host closed a remote session: back to the connect screen, on its remote tab, to connect again. The
   * token isn't kept anywhere, so it is asked for again, and the editor never reconnects by itself.
   */
  async reconnectRemote(): Promise<void> {
    await this.closeProject()
    if (this.projectPath.value === null) this.welcomeMode.value = "remote"
  }

  /**
   * The certificate a TLS host presents and what is pinned for it (nothing is sent, nothing is pinned): the form shows
   * the fingerprint for the user to confirm. undefined when the host couldn't be reached (the error is shown).
   */
  inspectDirect(host: string, port: number): Promise<PinInspection | undefined> {
    return this.run("Checking the host's certificate...", () => this.api.remote.inspectDirect(host, port))
  }

  async forgetPin(host: string, port: number): Promise<void> {
    await this.run(null, () => this.api.remote.forgetPin(host, port))
  }

  async removeRecentRemote(settings: RemoteSettings): Promise<void> {
    await this.run(null, () => this.api.remote.removeRecent(settings))
    await this.refreshRecentRemotes()
  }

  async refreshRecent(): Promise<void> {
    try {
      this.recent.value = await this.api.project.getRecent()
    } catch (e) {
      console.error("Failed to read recent projects:", e)
    }
  }

  async refreshHostLocation(): Promise<void> {
    try {
      this.hostLocation.value = await this.api.host.location()
    } catch (e) {
      console.error("Failed to locate N2EditorHost:", e)
    }
  }

  /** Picks a folder and opens it */
  async openProject(): Promise<void> {
    await this.afterOpen(await this.run("Opening project...", () => this.api.project.openDialog()))
  }

  /**
   * Picks a folder for a new project, asks for its name (the folder's name by default) and creates it with
   * N2EditorHost --create (engine #90)
   */
  async createProject(): Promise<void> {
    const folder = await this.run(null, () => this.api.project.pickNewFolder())
    if (!folder) return
    const name = await this.api.dialogs.prompt("Project name", basename(folder))
    if (name === null) return
    await this.creating(folder, name, false)
  }

  async openRecent(projectPath: string): Promise<void> {
    await this.afterOpen(
      await this.run(`Opening ${basename(projectPath)}...`, () => this.api.project.openRecent(projectPath))
    )
  }

  async removeRecent(projectPath: string): Promise<void> {
    await this.run(null, () => this.api.project.removeRecent(projectPath))
    await this.refreshRecent()
  }

  async closeProject(): Promise<void> {
    // A remote engine is disconnected from (the tunnel is closed; its host keeps running)
    const what = this.remote.value ? "disconnect" : "close the project"
    // The scene's unsaved changes stay in the remote host's memory (it autosaves when the editor disconnects): nothing
    // is discarded, and the question says so
    const kept = this.remote.value
      ? {
          note: " They stay in the remote host's memory (it autosaves when the editor disconnects), so disconnecting doesn't discard them.",
          label: "Disconnect without saving",
        }
      : undefined
    if (!(await this.confirmDiscard(what, kept))) return
    // Closing drops the text files open in the editor too
    const files = this.unsavedFiles()
    if (files.length > 0 && !(await this.api.dialogs.confirm(`${files.join(", ")} has unsaved changes.`, `Discard and ${what}`))) {
      return
    }
    await this.run(this.remote.value ? "Disconnecting..." : "Closing project...", () => this.api.project.close())
    this.projectPath.value = null
    await this.refreshRecent()
  }

  /** Starts the project's host again, with the scene and its unsaved changes; resolves whether it runs again */
  async restartHost(): Promise<boolean> {
    const connections = this.connections
    await this.overRestart("restart the host", "Restarting the editor host...", () => this.api.host.restart())
    return this.connections !== connections && this.api.engine.isConnected()
  }

  /** Sends what the page still holds back (a rename, the inspector's last edits): the page sets it */
  settleEdits: () => Promise<void> = async () => {}
  /** What else a restart brings back (the selection, the camera): each reads it now, and gives what puts it back */
  readonly keptOverRestart: Array<() => () => unknown> = []
  /** A restart brings its scene back: the autosave this takes is not asked about */
  private bringingBack = false
  /** The scene of a restart whose new host didn't start (a plugin that crashes it, say): the next restart brings it back */
  private notBroughtBack: { project: string | null; scene: KeptScene } | null = null

  /**
   * Runs something that restarts the host, and brings the open scene back with its unsaved changes: they go to the
   * scene's autosave (FlushAutosave, protocol 1.52.0), which the new host restores. The undo history was the old
   * host's. Changes that can't be kept (an older host, a file that can't be written) are asked about first, as anything
   * that discards them asks. Resolves with undefined when the user said no there, or the action failed.
   */
  private async overRestart<T>(what: string, label: string | null, restart: () => Promise<T>): Promise<T | undefined> {
    await this.settleEdits().catch((e) => console.error("Failed to send the last edits:", e))
    const scene = await this.sceneToKeep(what)
    if (scene === "cancelled") return undefined
    const others = this.keptOverRestart.map((keep) => keep())
    const connections = this.connections
    this.bringingBack = true
    let result: T | undefined
    try {
      result = await this.run(label, restart)
      const connected = this.api.engine.isConnected()
      this.notBroughtBack = connected || scene === null ? null : { project: this.projectPath.value, scene }
      if (this.connections !== connections && connected && scene !== null && (await this.bringBack(scene))) {
        for (const putBack of others) {
          try {
            await putBack()
          } catch (e) {
            console.error("Failed to restore the view after the restart:", e)
          }
        }
      }
    } finally {
      this.bringingBack = false
    }
    // Not the autosave this restart used, but one a crash left before
    const now = this.scene.value
    if (now && this.autosaveAsked !== sceneKey(now)) void this.checkAutosave(now)
    return result
  }

  /** The open scene, its unsaved changes written where the next host finds them; null when there is none */
  private async sceneToKeep(what: string): Promise<KeptScene | null | "cancelled"> {
    // The prefab stage is the host's and is not kept: it asks about its own changes
    if (!(await this.ensurePrefabStageClosed(what))) return "cancelled"
    if (!this.api.engine.isConnected()) {
      const last = this.notBroughtBack
      return last !== null && last.project === this.projectPath.value ? last.scene : null
    }
    // What is known may be up to 100 ms old (an edit nobody has polled yet)
    await this.console.pollNow().catch((e) => console.debug("PollEvents failed:", e))
    await this.refreshScene()
    const kept = (unsaved: boolean): KeptScene | null => {
      const scene = this.scene.value
      return scene && { path: scene.path, name: scene.name, unsaved }
    }
    if (!this.sceneDirty.value) return kept(false)
    const flush = this.api.engine.flushAutosave?.bind(this.api.engine)
    if (flush && !this.hostReadOnly.value && hostHasFlushAutosave(this.serverInfo.value?.protocolVersion)) {
      try {
        if ((await flush()).exists) return kept(true)
      } catch (e) {
        console.error("Failed to keep the unsaved changes for the restart:", e)
      }
    }
    return (await this.confirmDiscard(what)) ? kept(false) : "cancelled"
  }

  /** Opens the kept scene in the new host and restores its unsaved changes; whether it is the open scene again */
  private async bringBack(kept: KeptScene): Promise<boolean> {
    // The host itself is asked: what the page knows may still be on its way
    const open = await this.api.engine.getOpenScene().catch(() => null)
    if (kept.path === "") {
      // A scene without a file is only in the autosave: an empty one of its name takes it
      if (!kept.unsaved) return false
      if (!(await this.sceneAction("Opening scene...", () => this.api.engine.newScene("", kept.name)))) return false
    } else if (open?.path !== kept.path) {
      if (!(await this.sceneAction("Opening scene...", () => this.api.engine.openScene(kept.path)))) return false
    } else {
      await this.refreshScene()
    }
    if (kept.unsaved) {
      const restored = await this.restoreAutosave()
      const scene = this.scene.value
      if (scene) this.autosaveAsked = sceneKey(scene)
      if (!restored) {
        // The file is still there: Edit > Recover autosave... asks again
        if (scene) this.autosaveDeferred.value = sceneKey(scene)
        this.error.value = `The scene's unsaved changes couldn't be put back: ${this.error.value ?? "unknown error"}\nThey are in its autosave (Edit > Recover autosave...).`
        return false
      }
    }
    return true
  }

  async stopHost(): Promise<void> {
    if (!(await this.confirmDiscard("stop the host"))) return
    await this.run("Stopping the editor host...", () => this.api.host.stop())
  }

  /**
   * The banner's and the admin section's "Enable extensions": the main process asks whether to trust this project's
   * editor extensions (its own dialog, which the page cannot answer), and on Trust restarts the host with them
   * enabled, as restartHost does. Resolves true when the host was restarted with extensions; false when the user said
   * no.
   */
  async enableExtensions(): Promise<boolean> {
    const restart = () => this.api.project.enableExtensions()
    return (await this.overRestart("restart the host with extensions", "Restarting the editor host with extensions...", restart)) === true
  }

  /**
   * Forgets the trust given to this local project's folder. The running host keeps the extensions it loaded until it
   * restarts (the state says so); nothing is restarted here.
   */
  async forgetExtensionTrust(): Promise<void> {
    await this.run(null, () => this.api.project.forgetExtensionTrust())
  }

  /** Picks the N2EditorHost executable */
  async locateHost(): Promise<void> {
    const location = await this.run(null, () => this.api.host.locate())
    if (location) this.hostLocation.value = location
  }

  dismissError(): void {
    this.error.value = null
  }

  /** Asks the editor to show a panel (and, for Project Settings, one of its sections) */
  requestPanel(id: string, section?: string): void {
    const seq = (this.panelRequest.peek()?.seq ?? 0) + 1
    this.panelRequest.value = section === undefined ? { id, seq, opened: false } : { id, section, seq, opened: false }
  }

  /** The editor showed the requested panel: a later mount of the editor does not show it again */
  markPanelRequestOpened(seq: number): void {
    const request = this.panelRequest.peek()
    if (request && request.seq === seq && !request.opened) this.panelRequest.value = { ...request, opened: true }
  }

  /** The request is done with (its panel picked the section, or the project changed): nothing is asked any more */
  clearPanelRequest(seq?: number): void {
    const request = this.panelRequest.peek()
    if (request && (seq === undefined || request.seq === seq)) this.panelRequest.value = null
  }

  /** Shows a failure from elsewhere in the editor (a panel's action), and logs it */
  reportError(what: string, e: unknown): void {
    console.error(`${what}:`, e)
    this.noteDenial(e)
    this.error.value = `${what}: ${errorTextOf(e)}`
  }

  /**
   * A command the host refused whole (ErrorCoded readOnly or forbidden) changed nothing: the failure is shown with the
   * host's own message, like any other. A readOnly one also means the host is read-only whatever its ServerInfo said
   * (a host that does not say so up front), so the writes are disabled from now on.
   */
  private noteDenial(e: unknown): void {
    if (errorCodeOf(e) === "readOnly") this.deniedAsReadOnly.value = true
  }

  /**
   * Shows an opened project. A folder that isn't a project yet (no project.n2proj) can be made one where it is:
   * --create adopts it, keeping its files and (with --project-id from-path) its assets' UUIDs.
   */
  private async afterOpen(result: OpenProjectResult | null | undefined): Promise<void> {
    if (result?.kind === "opened") {
      this.projectPath.value = result.path
    } else if (result?.kind === "notAProject") {
      const unavailable = this.createUnavailable.value
      if (unavailable) {
        this.error.value = `${result.message}. ${unavailable}.`
      } else if (
        await this.api.dialogs.confirm(
          `${result.message}.\n\nMake it a project? Its files are kept, and its assets keep their UUIDs.`,
          "Create project here"
        )
      ) {
        const name = await this.api.dialogs.prompt("Project name", basename(result.path))
        if (name !== null) await this.creating(result.path, name, true)
      }
    }
    await this.refreshRecent()
  }

  /** Creates a project in a folder the editor offered; one that already is a project can be opened instead */
  private async creating(folder: string, name: string, adopt: boolean): Promise<void> {
    const result: CreateProjectResult | undefined = await this.run(`Creating ${name || basename(folder)}...`, () =>
      this.api.project.create(folder, name, adopt)
    )
    if (result?.kind === "opened") {
      this.projectPath.value = result.path
      await this.refreshRecent()
    } else if (result?.kind === "alreadyAProject") {
      if (await this.api.dialogs.confirm(`${result.message}.\n\nOpen it?`, "Open project")) {
        await this.afterOpen(
          await this.run(`Opening ${basename(result.path)}...`, () => this.api.project.openFolder(result.path))
        )
      }
    }
  }

  /** Runs an action: busy while it runs, its failure in error (it resolves with undefined then) */
  private async run<T>(
    label: string | null,
    action: () => Promise<T>,
    handled?: (e: unknown) => boolean
  ): Promise<T | undefined> {
    batch(() => {
      this.error.value = null
      if (label) this.busy.value = label
    })
    try {
      return await action()
    } catch (e) {
      if (handled?.(e)) return undefined
      const message = errorTextOf(e)
      this.noteDenial(e)
      // The editor cancelled it itself (stopped or closed while a host started, the page reloaded): no error
      if (!message.startsWith("Cancelled:")) this.error.value = message
      return undefined
    } finally {
      if (label) this.busy.value = null
    }
  }

  private onHostState(state: HostState): void {
    const previous = this.host.value
    this.host.value = state
    // The main process closed the project (a page reload does that); the welcome screen shows again. Checked
    // before anything else: closing a stopped host's project changes neither its status nor its launch.
    if (state.projectPath === null && this.projectPath.value !== null) this.projectPath.value = null
    if (state.status === previous.status && state.launch === previous.launch) return
    if (state.status === "starting") {
      this.console.note(
        "info",
        state.mode === "remote"
          ? state.direct
            ? `Connecting to ${state.projectPath ?? "the remote engine"}`
            : `Opening an SSH tunnel to ${state.projectPath ?? "the remote engine"}`
          : `Starting N2EditorHost for ${state.projectPath ?? "the project"}`
      )
    } else if ((state.status === "exited" || state.status === "failed") && state.message) {
      this.console.note("error", state.message)
    }
  }

  private onConnection(connected: boolean): void {
    this.clientStats.connectionChanged(connected)
    batch(() => {
      this.connections++
      // A host that was reached some other way: what to bring back is no longer known to be right
      if (connected && !this.bringingBack) this.notBroughtBack = null
      this.autosaveAsked = null
      this.autosaveDeferred.value = null
      this.api.dialogs.dismissAutosave()
      this.historyReads++
      this.history.value = EmptyHistoryStatus // GetHistory below says what the host has (it may be a running host)
      this.connected.value = connected
      this.deniedAsReadOnly.value = false
      this.serverInfo.value = connected ? this.api.engine.serverInfo() : null
      this.extensionsUiRevision.value = null // another host (or none): its revision is not this one's
      if (connected) this.extensionOutput.clear() // another connection: its lines are not this one's
      if (!connected) {
        this.scene.value = null
        this.sceneFetches++ // an answer still on its way is for a connection that is gone
      }
      // A host keeps the stage for its session only: whatever was open is gone, and GetPrefabStage says what is
      this.stageFetches++
      this.prefabStage.value = null
      this.hostPlugins.value = null // another host (or none): its answer is not this one's
      this.pluginReads++
      this.lastSeenRevision = null
      this.sceneMissed = false
      this.recordSceneChange({ full: true, entityIds: [] }) // another host (or none): nothing held is valid
    })
    if (connected) {
      this.console.connect(this.host.value.launch)
      void this.refreshScene()
      void this.refreshHistory()
      void this.refreshPrefabStage()
      void this.refreshHostPlugins()
    } else {
      this.console.disconnect()
    }
  }

  // ==================== Native plugins (protocol 1.37.0) ====================

  /** Reads what the host did about the project's plugins (GetPlugins), once per connection: it never changes */
  async refreshHostPlugins(): Promise<void> {
    const get = this.api.engine.getPlugins?.bind(this.api.engine)
    if (!get || !this.pluginsSupported.value || !this.api.engine.isConnected()) return
    const read = ++this.pluginReads
    try {
      const info = await get()
      if (read === this.pluginReads) this.hostPlugins.value = info
    } catch (e) {
      // A host without a project answers an Error: there is nothing to show
      console.error("Failed to read the host's native plugins:", e)
    }
  }

  /**
   * "Plugin permission...": the main process asks, in its own dialog (the page passes no answer), and records it. An
   * answer that changes whether the editor's host should load the plugins restarts it, as restartHost does (what that
   * keeps is written before the question: the main process can't ask the page midway).
   */
  async reviewPluginTrust(): Promise<void> {
    const review = this.api.project.reviewPluginTrust?.bind(this.api.project)
    if (!review) return
    await this.overRestart("change the plugin permission (a changed answer restarts the host)", null, () => review())
  }

  // ==================== The prefab stage (protocol 1.26.0) ====================

  /** Reads the open stage (GetPrefabStage); none when the host doesn't have the capability */
  async refreshPrefabStage(): Promise<void> {
    const get = this.api.engine.getPrefabStage?.bind(this.api.engine)
    if (!get || !this.prefabStageAvailable.value || !this.api.engine.isConnected()) return
    const fetch = ++this.stageFetches
    try {
      const stage = await get()
      if (fetch === this.stageFetches && this.api.engine.isConnected()) this.prefabStage.value = stage
    } catch (e) {
      console.debug("GetPrefabStage failed:", e)
    }
  }

  /** Takes a stage command's answer as the stage (the prefabStageChanged event says the same soon) */
  private takeStage(stage: PrefabStage | null): void {
    this.stageFetches++
    this.prefabStage.value = stage
    if (stage) this.lastStageMode.value = stage.mode
    void this.console.pollNow().catch(() => {}) // the panels hear of the scene change now, not in 100 ms
  }

  /**
   * Opens a prefab (asset UUID or res:// path) in the prefab stage: the scene is parked by the host, the stage is the
   * loaded scene until it is closed. mode: the last one used (anchorEntityId given: In Scene at that instance). Another
   * stage open is closed first (asking about its unsaved changes). Resolves whether the stage is open now.
   */
  async openPrefabStage(uuidOrPath: string, mode?: PrefabStageMode, anchorEntityId = ""): Promise<boolean> {
    const open = this.api.engine.openPrefabStage?.bind(this.api.engine)
    if (!open || !this.prefabStageAvailable.value) {
      this.error.value = "Edit prefab: this host has no prefab stage (it is older than protocol 1.26.0)"
      return false
    }
    if (this.refusedWhilePlaying("Edit prefab")) return false
    const current = this.prefabStage.value
    if (current && (current.path === uuidOrPath || current.prefabUuid === uuidOrPath)) return true
    if (current && !(await this.ensurePrefabStageClosed("open another prefab"))) return false
    let wanted: PrefabStageMode = mode ?? (anchorEntityId !== "" ? "context" : this.lastStageMode.value)
    if (wanted === "context" && !this.prefabStageContextAvailable.value) wanted = "isolated"
    const stage = await this.run("Opening prefab...", () => open(uuidOrPath, wanted, anchorEntityId))
    if (stage === undefined) return false
    this.takeStage(stage)
    return stage !== null
  }

  /** Switches the open stage between Isolated and In Scene (not an edit) */
  async setPrefabStageMode(mode: PrefabStageMode): Promise<void> {
    const set = this.api.engine.setPrefabStageMode?.bind(this.api.engine)
    const stage = this.prefabStage.value
    if (!set || !stage || stage.mode === mode) return
    if (mode === "context" && !this.prefabStageContextAvailable.value) return
    const next = await this.run(null, () => set(mode))
    if (next !== undefined) this.takeStage(next)
  }

  /** Writes the stage to its .prefab file; resolves whether it was saved */
  async savePrefabStage(): Promise<boolean> {
    const save = this.api.engine.savePrefabStage?.bind(this.api.engine)
    if (!save || !this.prefabStage.value) return false
    if (this.refusedByReadOnlyHost("Save prefab")) return false
    const saved = await this.run("Saving prefab...", () => save())
    if (saved === undefined) return false
    this.takeStage(saved)
    return true
  }

  /**
   * Closes the stage and gets the scene back: with unsaved changes asks Save, Discard or Cancel first. Resolves whether
   * it is closed (true when none was open).
   */
  async closePrefabStage(): Promise<boolean> {
    return this.ensurePrefabStageClosed("close it")
  }

  /**
   * Before something the stage stands in the way of (Play, opening a scene or another prefab, closing the project):
   * closes it, asking about its unsaved changes. Resolves whether to go on; true when no stage is open.
   */
  async ensurePrefabStageClosed(action: string): Promise<boolean> {
    const close = this.api.engine.closePrefabStage?.bind(this.api.engine)
    if (!this.prefabStage.value || !close) return true
    // What is known may be up to 100 ms old (an edit nobody has polled yet): ask the host before deciding
    if (this.api.engine.isConnected()) {
      await this.console.pollNow().catch((e) => console.debug("PollEvents failed:", e))
      await this.refreshPrefabStage()
    }
    const stage = this.prefabStage.value
    if (!stage) return true
    let discard = false
    if (stage.dirty) {
      const choice = await this.api.dialogs.unsaved(
        `The prefab ${stage.name || stage.path} has unsaved changes.`,
        `Discard and ${action}`
      )
      if (choice === "cancel") return false
      if (choice === "save") {
        if (!(await this.savePrefabStage())) return false
      } else {
        discard = true
      }
    }
    const closed = await this.run("Closing prefab...", () => close(discard))
    if (closed === undefined) return false
    this.takeStage(null)
    return true
  }

  // ==================== Scenes ====================

  /** The newest scene revision any sceneChanged event named on this connection; null when unknown */
  get newestSceneRevision(): number | null {
    return this.lastSeenRevision
  }

  /**
   * Before something discards the loaded scene's unsaved changes: asks whether to save them (and saves), drop them or
   * not go on. Resolves whether to go on; always true when there are none.
   */
  /**
   * The names of the text files open in the editor with unsaved changes: the page sets it (the assets state owns the
   * tabs), so closing the project or the window asks about them as it does about the scene
   */
  unsavedFiles: () => string[] = () => []

  async confirmDiscard(action: string, kept?: { note: string; label: string }): Promise<boolean> {
    // A prefab stage stands in front of the scene: it is closed first (asking about its own changes), then the scene's
    if (!(await this.ensurePrefabStageClosed(action))) return false
    // What is known may be up to 100 ms old (an edit nobody has polled yet): ask the host before deciding
    if (this.api.engine.isConnected()) {
      await this.console.pollNow().catch((e) => console.debug("PollEvents failed:", e))
      await this.refreshScene()
    }
    const scene = this.scene.value
    if (!scene || !this.sceneDirty.value) return true
    const choice = await this.api.dialogs.unsaved(
      `${scene.name || "Untitled"} has unsaved changes.${kept?.note ?? ""}`,
      kept?.label ?? `Discard and ${action}`
    )
    if (choice === "cancel") return false
    if (choice === "discard") return true
    return (await this.saveScene()) !== undefined
  }

  /** Opens a scene file (a res:// path), after asking about unsaved changes; undefined when not done */
  async openScene(path: string): Promise<SceneInfoResponse | undefined> {
    if (this.refusedWhilePlaying("Open scene")) return undefined
    if (!(await this.confirmDiscard("open the scene"))) return undefined
    const opened = await this.sceneAction("Opening scene...", () => this.api.engine.openScene(path))
    // The host looks for an autosave a crash left whenever a scene is opened (again too: that is reverting it)
    if (opened) void this.checkAutosave(opened)
    return opened
  }

  /**
   * Asks for the new scene's path (a res:// path; the default is offered) and makes an empty scene there, which becomes
   * the loaded one, after asking about unsaved changes. undefined when not done.
   */
  async newScene(defaultPath = "res://scenes/Untitled.scene"): Promise<SceneInfoResponse | undefined> {
    if (this.refusedWhilePlaying("New scene")) return undefined
    // The unsaved changes first: a "no" there shouldn't come after the user has typed a path
    if (!(await this.confirmDiscard("create the scene"))) return undefined
    const path = this.checkedScenePath(await this.api.dialogs.prompt("New scene (a res:// path)", defaultPath))
    if (path === "") return undefined
    const made = await this.sceneAction("Creating scene...", () => this.api.engine.newScene(path, ""))
    if (made) void this.checkAutosave(made)
    return made
  }

  /**
   * While a game runs, or on a read-only host, the scene can't be changed: says so (error banner) and returns true for
   * an action that would change it
   */
  refusedWhilePlaying(what: string): boolean {
    if (this.playMode.value !== null) {
      this.error.value = `${what}: not while ${this.playMode.value}. Stop the game first.`
      return true
    }
    return this.refusedByReadOnlyHost(what)
  }

  /** On a read-only host nothing is written (saving included, which a game doesn't stop): says so, and returns true */
  refusedByReadOnlyHost(what: string): boolean {
    const reason = this.hostReadOnlyReason.value
    if (reason === null) return false
    this.error.value = `${what}: ${reason}`
    return true
  }

  /** What was typed as a scene path, as the host takes it; "" when cancelled or empty, or when it can't be one (error says why) */
  private checkedScenePath(input: string | null): string {
    if (input === null) return ""
    const problem = scenePathProblem(input)
    if (problem) {
      this.error.value = problem
      return ""
    }
    return normalizeScenePath(input)
  }

  /** Writes the loaded scene to its file; a scene with no file asks for a path first (saveSceneAs) */
  async saveScene(): Promise<SceneInfoResponse | undefined> {
    const scene = this.scene.value
    if (!scene) return undefined
    if (this.refusedByReadOnlyHost("Save scene")) return undefined
    // Ctrl+S in the prefab stage saves the prefab (the scene can't be saved until the stage is closed)
    if (this.prefabStage.value) {
      await this.savePrefabStage()
      return undefined
    }
    if (scene.path === "") return this.saveSceneAs()
    return this.sceneAction("Saving scene...", () => this.api.engine.saveSceneToFile(""))
  }

  /** Asks for a path and writes the loaded scene there; it becomes the scene's file */
  async saveSceneAs(): Promise<SceneInfoResponse | undefined> {
    const scene = this.scene.value
    if (!scene) return undefined
    if (this.refusedByReadOnlyHost("Save scene")) return undefined
    if (this.prefabStage.value) {
      this.error.value = "Save as: not while a prefab is open. Close the prefab first."
      return undefined
    }
    const name = (scene.name || "Untitled").replace(/[\\/:*?"<>|]/g, "_")
    const input = await this.api.dialogs.prompt(
      "Save scene as (a res:// path)",
      scene.path || `res://scenes/${name}.scene`
    )
    const path = this.checkedScenePath(input)
    if (path === "") return undefined
    const saved = await this.sceneAction("Saving scene...", () => this.api.engine.saveSceneToFile(path))
    // The scene is another file now, which may have an autosave of its own
    if (saved) void this.checkAutosave(saved)
    return saved
  }

  /** Runs a scene command, and takes the scene info it answers as the loaded scene's (the events say the same soon) */
  private async sceneAction(
    label: string,
    action: () => Promise<SceneInfoResponse>
  ): Promise<SceneInfoResponse | undefined> {
    const result = await this.run(label, action)
    if (result && this.api.engine.isConnected()) {
      this.sceneFetches++ // a GetOpenScene still on its way is older than this
      this.scene.value = result
      void this.console.pollNow().catch(() => {}) // the panels hear of it now, not in 100 ms
    }
    return result
  }

  /** Fetches the loaded scene (GetOpenScene); none when the host has no scene or doesn't have the command */
  async refreshScene(): Promise<void> {
    const fetch = ++this.sceneFetches
    let scene: SceneInfoResponse | null = null
    if (this.api.engine.isConnected()) {
      this.sceneFetchesInFlight++
      try {
        scene = await this.api.engine.getOpenScene()
      } catch (e) {
        // An error answer means no scene (or a host before protocol 1.3); a dropped connection is reported elsewhere
        console.debug("GetOpenScene failed:", e)
      } finally {
        this.sceneFetchesInFlight--
      }
    }
    // Not for a connection that dropped while waiting, or when a newer fetch started
    if (fetch === this.sceneFetches && this.api.engine.isConnected()) {
      this.scene.value = scene
      // A scene this connection hasn't asked about (the host opened its startup scene, or another client changed it)
      if (scene && this.autosaveAsked !== sceneKey(scene)) void this.checkAutosave(scene)
    }
  }

  // ==================== Undo history ====================

  /** Reads the host's history (GetHistory) into history; a host without it (before protocol 1.6) has none */
  async refreshHistory(): Promise<void> {
    const read = ++this.historyReads
    let status = EmptyHistoryStatus
    if (this.api.engine.isConnected()) {
      try {
        status = historyStatusOf(await this.api.engine.getHistory())
      } catch (e) {
        console.debug("GetHistory failed:", e)
      }
    }
    if (read === this.historyReads) this.history.value = status
  }

  /**
   * After an undo, a redo, a restore or anything else the panels should hear of now rather than at the next poll:
   * polls the host's events (the scene's change reaches the hierarchy and the inspector) and reads the history
   */
  async syncAfterEdit(): Promise<void> {
    await Promise.all([
      this.console.pollNow().catch((e) => console.debug("PollEvents failed:", e)),
      this.refreshHistory(),
    ])
  }

  /**
   * Takes an undo's or redo's answer as the scene's revisions at once (the events say the same soon): when it brings
   * the scene back to the state it was saved at, savedRevision == revision and the unsaved marker goes
   */
  applyEditResult(result: EditResultResponse): void {
    const scene = this.scene.value
    if (!scene || result.revision < scene.revision) return
    this.scene.value = { ...scene, revision: result.revision, savedRevision: result.savedRevision }
  }

  // ==================== Autosave recovery ====================

  /**
   * Asks about the scene's autosave when the host has one that a crash left (GetAutosave; a host before protocol 1.6
   * has none to ask about): restore it (RestoreAutosave, one undoable step), discard it (DiscardAutosave), or decide
   * later (the host keeps it and writes no new one until the user decides or saves). Asked once per scene per
   * connection, and never when the scene has unsaved changes (then the autosave is this host's own copy of them),
   * unless the user already put the question off for this scene (autosaveOutstanding). A question already on screen is
   * not asked twice; when it is answered the scene it was about may be another one, which is then asked about instead.
   * manual: the user asked (recoverAutosave), so the scene's unsaved changes don't matter.
   */
  async checkAutosave(scene: SceneInfoResponse, manual = false): Promise<void> {
    const connection = this.connections
    if (this.autosaveAsking === connection) return
    this.autosaveAsking = connection
    let next: SceneInfoResponse | null = null
    try {
      next = await this.askAutosave(scene, manual, connection)
    } finally {
      if (this.autosaveAsking === connection) this.autosaveAsking = null
    }
    if (next && connection === this.connections) await this.checkAutosave(next)
  }

  /** One round of checkAutosave; resolves the scene to ask about next when the answer turned out to be for another one */
  private async askAutosave(
    scene: SceneInfoResponse,
    manual: boolean,
    connection: number
  ): Promise<SceneInfoResponse | null> {
    // Recovering (restore or discard) writes: a read-only host is not asked, and keeps its autosave
    if (this.hostReadOnly.value) return null
    // The restart asks itself, once the scene it brings back is there
    if (this.bringingBack) return null
    const key = sceneKey(scene)
    let info
    try {
      info = await this.api.engine.getAutosave()
    } catch (e) {
      // Not marked as asked: a transient failure is tried again at the next opportunity
      console.debug("GetAutosave failed:", e)
      return null
    }
    if (connection !== this.connections) return null // another host: its autosave is another question
    this.autosaveAsked = key
    if (!info.exists && this.autosaveDeferred.value === key) this.autosaveDeferred.value = null
    const current = this.scene.value
    if (!current) return null
    // Another scene was loaded meanwhile: that one is the question now
    if (sceneKey(current) !== key) return current
    const deferred = this.autosaveDeferred.value === key
    if (!info.exists || !(manual || deferred || shouldOfferAutosave(current, info))) return null
    let intro = ""
    for (;;) {
      const choice = await this.api.dialogs.autosave(
        intro + describeAutosave(current.name, info, undefined, current.path === "")
      )
      if (connection !== this.connections) return null
      const now = this.scene.value
      // The answer is for the scene that was asked about, and for no other
      if (!now || sceneKey(now) !== key) return now
      if (choice === "restore") {
        this.error.value = null
        if (await this.restoreAutosave()) {
          this.autosaveDeferred.value = null
          return null
        }
        // It failed (the host said why): the question stays, with Discard to get rid of a bad file
        intro = `The autosave couldn't be restored: ${this.error.value ?? "unknown error"}\n\n`
        this.autosaveDeferred.value = key
        continue
      }
      if (choice === "discard") {
        await this.run(null, () => this.api.engine.discardAutosave())
        this.autosaveDeferred.value = null
      } else {
        this.autosaveDeferred.value = key // Edit > Recover autosave... asks again
      }
      return null
    }
  }

  /** Asks about the loaded scene's autosave now (Edit > Recover autosave...), after a "Decide later" or a failed restore */
  async recoverAutosave(): Promise<void> {
    if (this.refusedWhilePlaying("Recover autosave")) return
    const scene = this.scene.value
    if (scene) await this.checkAutosave(scene, true)
  }

  /** Replaces the loaded scene's content with its autosave (one undoable step), and has everything follow */
  async restoreAutosave(): Promise<SceneInfoResponse | undefined> {
    const result = await this.run("Restoring the autosave...", () => this.api.engine.restoreAutosave())
    if (result && this.api.engine.isConnected()) {
      batch(() => {
        this.sceneFetches++ // a GetOpenScene still on its way is older than this
        this.scene.value = result
        // The content was replaced: nothing held about the objects is valid
        this.recordSceneChange({ full: true, entityIds: [] })
      })
      await this.syncAfterEdit()
    }
    return result
  }

  /** Whatever runs a play session says so (a reason to show), and ends it with null: Undo and Redo are off meanwhile */
  setPlayMode(reason: string | null): void {
    this.playMode.value = reason
  }

  /** Applies the host's state events; log events are the console's */
  private onEvents(events: EditorEvent[]): void {
    let refetch = false
    // After missed events everything may have changed, whatever ids this poll's events carry
    const pending: { change: SceneChange | null } = { change: this.sceneMissed ? { full: true, entityIds: [] } : null }
    this.sceneMissed = false
    let assetsChange: AssetsChangedEvent | null = null
    batch(() => {
      for (const event of events) {
        if (event.kind === "extensionOutput") {
          this.extensionOutput.addEvent(event)
          continue
        }
        const parsed = parseStateEvent(event)
        if (!parsed) continue
        if (parsed.kind === "prefabStageChanged") {
          this.stageFetches++ // an older GetPrefabStage still on its way is out of date
          this.prefabStage.value = parsed.stage
          if (parsed.stage) this.lastStageMode.value = parsed.stage.mode
        } else if (parsed.kind === "sceneChanged") {
          const objects = sceneChangeOf(parsed, this.lastSeenRevision)
          if (parsed.full) this.sceneReplacedCount.value++
          if (objects) pending.change = mergeSceneChange(pending.change, objects)
          // The host's scene revision never goes down while it runs (loading a scene moves it up too)
          this.lastSeenRevision = Math.max(this.lastSeenRevision ?? 0, parsed.revision)
          const scene = this.scene.value
          if (scene && parsed.path !== "" && scene.path === parsed.path && this.sceneFetchesInFlight === 0) {
            // Same scene file, nothing being fetched: its revisions moved. (A scene with no file can't be told from
            // another one without fetching, and a fetch in flight must not be cancelled: its answer is the truth.)
            if (parsed.revision < scene.revision) continue // older than what is known
            this.scene.value = { ...scene, revision: parsed.revision, savedRevision: parsed.savedRevision }
          } else {
            // Another scene was loaded (or none was known): its name and uuid come from GetOpenScene
            refetch = true
          }
        } else if (parsed.kind === "assetsChanged") {
          // Several in one poll are one change that lists every path any of them did
          assetsChange = mergeAssetsChanges(assetsChange, parsed)
          this.assetsChangeCount.value++
        } else if (parsed.kind === "historyChanged") {
          this.historyReads++ // an older GetHistory still on its way is out of date
          this.history.value = {
            canUndo: parsed.canUndo,
            canRedo: parsed.canRedo,
            label: parsed.label,
            redoLabel: parsed.redoLabel,
            undoCount: parsed.undoCount,
            redoCount: parsed.redoCount,
          }
        } else if (parsed.kind === "frameChanged") {
          this.frameChangeCount.value++
        } else if (parsed.kind === "extensionsChanged") {
          this.extensionsUiRevision.value = parsed.uiRevision
          this.extensionsChangeCount.value++
        } else {
          this.projectChangeCount.value++
        }
      }
      if (assetsChange) this.lastAssetsChange.value = assetsChange
    })
    if (pending.change) this.recordSceneChange(pending.change)
    if (refetch) void this.refreshScene()
  }

  /** Publishes a change for the panels */
  private recordSceneChange(change: SceneChange): void {
    batch(() => {
      this.lastSceneChange.value = change
      this.sceneChangeCount.value++
    })
  }
}
