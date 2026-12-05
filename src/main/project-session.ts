// The open project and its editor host process (#6: one host per project). Opening a project launches
// N2EditorHost for it (HostProcess), waits for the ready line and connects with the host's token; opening another,
// closing it, a page reload and quitting the editor stop the host. Node only (no Electron): the dialogs are in
// project-ipc.ts, and everything here is unit tested with fakes.
//
// Remote mode (frontend issue #21) shares the session: connectRemote opens an SSH tunnel (ssh-tunnel.ts) to a host
// that is already running and connects through it. That host isn't the editor's: nothing here starts, stops or kills
// it, and closing the project, a reload or quitting only ends the tunnel's ssh.
import * as fs from "fs"
import * as path from "path"
import type {
  ConnectionState,
  CreateProjectResult,
  ExtensionTrustState,
  HostState,
  OpenProjectResult,
  PluginTrustState,
} from "../shared/api"
import { NoExtensionLaunch, type ExtensionLaunch } from "./extension-trust"
import { NoPluginLaunch, type PluginLaunch } from "./plugin-trust"
import {
  CreateOptions,
  CreateProjectError,
  CreatedProject,
  HostCapabilities,
  HostExit,
  HostProcess,
  LaunchOptions,
  ProbeOptions,
  createProjectWithHost,
  describeExit,
  probeHostCapabilities,
} from "./host-launcher"
import type { HostSettings } from "./host-settings"
import type { ProjectFiles } from "./project-files"
import type { RecentProjects } from "./recent-projects"
import type { RecentRemotes } from "./recent-remotes"
import type { EngineTarget } from "./engine-ipc"
import type { PinStore } from "./pin-store"
import { FingerprintMismatchError } from "../protocol/tls-pin"
import { HostBusyError } from "../protocol/engine-client"
import { describeDirect, describeMismatch, parseDirectRemoteSettings, requiredFingerprint } from "./direct-remote"
import { RemoteSettings, SshTunnel, TunnelOptions, describeRemote, parseRemoteSettings } from "./ssh-tunnel"

/** The project file a folder needs to be a project (engine #90) */
export const ProjectFileName = "project.n2proj"

function notAProject(folder: string, detail?: string): OpenProjectResult {
  return {
    kind: "notAProject",
    path: folder,
    message: detail ?? `${folder} isn't a project: it has no ${ProjectFileName}`,
  }
}

/** After Shutdown (stop), how long the host gets to exit before it is killed */
export const StopGraceMs = 3000

/**
 * After a failed connection, how long to wait for the host's exit before killing it: the socket's close usually
 * arrives before the process's, and a host that died says why in its exit code and last output
 */
export const ConnectFailureExitWaitMs = 500

/** An operation that was queued before the editor quit, the page reloaded or the project closed */
export class CancelledError extends Error {
  constructor(message = "Cancelled: the page reloaded or the project was closed") {
    super(message)
    this.name = "CancelledError"
  }
}

/** What the session needs of an SshTunnel */
export type TunnelHandle = Pick<SshTunnel, "localPort" | "exit" | "pid" | "lastOutput" | "onExit" | "kill">

/**
 * What the session needs of ExtensionTrust (extension-trust.ts): whether a LOCAL project's host is started with
 * --editor-extensions. Never asked for a remote engine, and without one (tests, other launchers) no host gets the flag.
 */
export interface ExtensionGate {
  forOpen(projectDir: string): Promise<ExtensionLaunch>
  forRestart(projectDir: string): ExtensionLaunch
  enable(projectDir: string): Promise<ExtensionLaunch | null>
  revoke(projectDir: string, runningWithFlag: boolean): ExtensionTrustState | null
}

/**
 * What the session needs of PluginTrust (plugin-trust.ts): whether a LOCAL project's hosts are started with
 * --allow-plugins. Never asked for a remote engine, and without one (tests, other launchers) no host gets the flag.
 */
export interface PluginGate {
  forLaunch(projectDir: string): Promise<PluginLaunch>
  review(projectDir: string): Promise<PluginLaunch | null>
}

/** What the session needs of EngineHost */
export interface EngineConnection {
  connectTo(port: number, token: string, target?: EngineTarget): Promise<ConnectionState>
  disconnect(): void
  close(): void
}

export interface ProjectSessionDeps {
  files: Pick<ProjectFiles, "open" | "close" | "rootPath">
  recent: Pick<RecentProjects, "add">
  settings: Pick<HostSettings, "require" | "readyTimeoutMs">
  engine: EngineConnection
  /** Tells the page the host's state changed */
  publish(state: HostState): void
  launch?: (options: LaunchOptions) => Promise<HostProcess>
  /** Opens an SSH tunnel for remote mode (default SshTunnel.open) */
  openTunnel?: (options: TunnelOptions) => Promise<TunnelHandle>
  /** Remembers the remotes that were connected to (their settings, never a token) */
  recentRemotes?: Pick<RecentRemotes, "add">
  /** The pinned certificate fingerprints of direct-address remotes (trust on first use) */
  pins?: Pick<PinStore, "get" | "pin">
  create?: (options: CreateOptions) => Promise<CreatedProject>
  /** N2EditorHost --help: what the host can do */
  probe?: (options: ProbeOptions) => Promise<HostCapabilities>
  /** Whether a folder holds a project.n2proj */
  isProject?: (dir: string) => boolean
  /** Logs for the developer (never with the token) */
  log?: (message: string) => void
  /** How long a stopped host gets to exit (default StopGraceMs) */
  stopGraceMs?: number
  /** The --renderer to start hosts with (undefined: the host's default); the play child gets the same */
  renderer?: () => string | undefined
  /** Decides --editor-extensions for local projects (trust prompt and record); without it the flag is never passed */
  extensions?: ExtensionGate
  /** Decides --allow-plugins for local projects (the question and its record); without it the flag is never passed */
  plugins?: PluginGate
}

/** Resolves once the host (or tunnel) has exited, or after ms (false then) */
function waitForExit(host: Pick<HostProcess, "onExit">, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms)
    host.onExit(() => {
      clearTimeout(timer)
      resolve(true)
    })
  })
}

export class ProjectSession {
  private host: HostProcess | null = null
  /** The SSH tunnel of the remote engine the editor is connected to (remote mode); never both this and a host */
  private tunnel: TunnelHandle | null = null
  /** The settings that tunnel was opened with (read only while it is current: sshRemote) */
  private tunnelSettings: RemoteSettings | null = null
  /** Kills the child being spawned (a host being launched, or --create), until it settles */
  private killLaunching: (() => void) | null = null
  /** The editor killed the child being spawned itself (cancelLaunch): its failure is a cancellation */
  private launchCancelled = false
  /** Set by shutdown(): nothing is ever spawned again */
  private disposed = false
  /** Aborted by shutdown(): a tunnel being opened is killed, or never spawned */
  private readonly shutdownSignal = new AbortController()
  /**
   * Bumped by closeProject (and so by a page reload) and shutdown: operations queued before that spawn nothing.
   * Each operation runs with the generation it was queued in (running).
   */
  private generation = 0
  private running = 0
  /** The --renderer the current (or last) host was launched with: the play child gets the same */
  private launchedRenderer: string | undefined
  /** The current (or last) host was launched with --editor-extensions */
  private launchedWithExtensions = false
  /** The current (or last) host was launched with --allow-plugins */
  private launchedWithPlugins = false
  private current: HostState = { status: "stopped", mode: "local", launch: 0, projectPath: null, message: null }
  // Operations run one at a time, in order: opening a project while another opens waits for it
  private queue: Promise<unknown> = Promise.resolve()

  private readonly launch: (options: LaunchOptions) => Promise<HostProcess>
  private readonly openTunnel: (options: TunnelOptions) => Promise<TunnelHandle>
  private readonly create: (options: CreateOptions) => Promise<CreatedProject>
  private readonly probe: (options: ProbeOptions) => Promise<HostCapabilities>
  private readonly isProject: (dir: string) => boolean
  /** Each host path's capabilities, asked once */
  private readonly capabilityCache = new Map<string, Promise<HostCapabilities>>()
  /** Kills the --help probes still running */
  private readonly probeKills = new Set<() => void>()

  private readonly stopGraceMs: number

  constructor(private readonly deps: ProjectSessionDeps) {
    this.launch = deps.launch ?? HostProcess.launch
    this.openTunnel = deps.openTunnel ?? SshTunnel.open
    this.create = deps.create ?? createProjectWithHost
    this.probe = deps.probe ?? probeHostCapabilities
    this.isProject = deps.isProject ?? ((dir) => fs.existsSync(path.join(dir, ProjectFileName)))
    this.stopGraceMs = deps.stopGraceMs ?? StopGraceMs
  }

  /**
   * What the host at hostPath can do, from N2EditorHost --help (asked once per path; a failed probe is asked again
   * next time). Never starts the engine.
   */
  capabilities(hostPath: string): Promise<HostCapabilities> {
    const cached = this.capabilityCache.get(hostPath)
    if (cached) return cached
    if (this.disposed) return Promise.reject(new CancelledError("Cancelled: the editor is closing"))
    let kill: (() => void) | null = null
    const probing = this.probe({ hostPath, onSpawned: (k) => this.probeKills.add((kill = k)) }).finally(() => {
      if (kill) this.probeKills.delete(kill)
    })
    this.capabilityCache.set(hostPath, probing)
    probing.catch(() => this.capabilityCache.delete(hostPath))
    return probing
  }

  /** Whether the host can create projects; false when asking it failed */
  private async canCreate(hostPath: string): Promise<boolean> {
    try {
      return (await this.capabilities(hostPath)).create
    } catch (e) {
      this.deps.log?.(`Couldn't ask N2EditorHost what it can do: ${e instanceof Error ? e.message : String(e)}`)
      return false
    }
  }

  get state(): HostState {
    return this.current
  }

  /** The --renderer the editor host was launched with (undefined: the host's default) */
  get hostRenderer(): string | undefined {
    return this.launchedRenderer
  }

  /** The open project's folder, or null */
  get projectPath(): string | null {
    return this.deps.files.rootPath
  }

  /**
   * Opens a project: stops any host, launches one for it and connects. A folder without project.n2proj, with a host
   * that has projects (engine #90), isn't opened: the result says so, and no host is started.
   */
  openProject(dir: string): Promise<OpenProjectResult> {
    return this.serial(() => this.open(dir))
  }

  /**
   * Makes a folder a project with N2EditorHost --create (engine #90), then opens it. name: the project's name
   * (empty: the folder's name). adopt: keep the asset UUIDs an existing folder's assets had
   * (--project-id from-path). A folder that already is a project is left alone, and the result says so.
   */
  createProject(dir: string, options: { name?: string; adopt?: boolean } = {}): Promise<CreateProjectResult> {
    return this.serial(async (): Promise<CreateProjectResult> => {
      const hostPath = this.deps.settings.require()
      const projectDir = path.resolve(dir)
      this.assertCanSpawn()
      this.launchCancelled = false
      try {
        const created = await this.create({
          hostPath,
          projectDir,
          name: options.name || undefined,
          projectId: options.adopt ? "from-path" : undefined,
          onSpawned: (kill) => (this.killLaunching = kill),
        })
        this.deps.log?.(`Created a project in ${projectDir} (projectId ${created.projectId})`)
      } catch (e) {
        if (this.launchCancelled) throw new CancelledError("Cancelled: creating the project was stopped")
        if (e instanceof CreateProjectError && e.kind === "alreadyAProject") {
          return { kind: "alreadyAProject", path: projectDir, message: e.message }
        }
        throw e
      } finally {
        this.killLaunching = null
      }
      const opened = await this.open(projectDir)
      if (opened.kind !== "opened") throw new Error(opened.message)
      return opened
    })
  }

  /** Whether the editor is connected (or connecting) to a remote engine through a tunnel it opened */
  get isRemote(): boolean {
    return this.current.mode === "remote"
  }

  /**
   * The ssh settings of the tunnel the editor is connected through (no token: the settings never hold one), or null with
   * no tunnel (a local host, a direct remote, or not connected). A served game's forward reuses them (game-forward.ts).
   */
  get sshRemote(): RemoteSettings | null {
    return this.tunnel !== null && this.current.status === "running" ? this.tunnelSettings : null
  }

  private remoteHostError(what: string): Error {
    return new Error(
      `The editor can't ${what} a remote engine's host: it didn't start it. Disconnect, then connect again${this.current.direct ? "" : " to reopen the tunnel"}.`
    )
  }

  /**
   * Remote mode: opens an SSH tunnel to a host that is already running (settings are validated here: the page's input
   * is never passed on unchecked) and connects through it with the token. Any local host or earlier tunnel is stopped
   * first. Resolves with the remote's name. The token goes to the engine connection and nowhere else: not the tunnel's
   * arguments or environment, a log line, the state or an error. Failing leaves nothing open.
   */
  connectRemote(settingsInput: unknown, token: unknown): Promise<string> {
    // Checked before anything is stopped
    let settings: ReturnType<typeof parseRemoteSettings>
    try {
      settings = parseRemoteSettings(settingsInput)
    } catch (e) {
      return Promise.reject(e)
    }
    if (typeof token !== "string" || token === "") return Promise.reject(new Error("Enter the host's access token"))
    return this.serial(async () => {
      const label = describeRemote(settings)
      await this.stopCurrent(false)
      this.assertCanSpawn()
      this.deps.files.close()
      const launch = this.current.launch + 1
      this.launchedWithExtensions = false
      this.launchedWithPlugins = false
      this.setState({ status: "starting", mode: "remote", direct: false, launch, projectPath: label, message: null, extensionTrust: undefined, pluginTrust: undefined })
      const failed = (message: string): void =>
        this.setState({ status: "failed", mode: "local", projectPath: null, message })

      let tunnel: TunnelHandle
      this.launchCancelled = false
      try {
        tunnel = await this.openTunnel({
          settings,
          signal: this.shutdownSignal.signal,
          onExit: (exit, t) => this.onTunnelExit(t, exit, label),
          onSpawned: (kill) => (this.killLaunching = kill),
        })
      } catch (e) {
        if (this.launchCancelled || this.disposed) {
          this.setState({ status: "stopped", mode: "local", projectPath: null, message: null })
          throw new CancelledError("Cancelled: the tunnel was closed while it opened")
        }
        failed(e instanceof Error ? e.message : String(e))
        throw e
      } finally {
        this.killLaunching = null
      }
      if (this.disposed) {
        tunnel.kill()
        throw new CancelledError("Cancelled: the editor is closing")
      }
      this.tunnel = tunnel
      this.tunnelSettings = settings
      this.deps.log?.(`SSH tunnel to ${label} opened (pid ${tunnel.pid ?? "?"}, local port ${tunnel.localPort})`)

      try {
        await this.deps.engine.connectTo(tunnel.localPort, token, settings.user === undefined ? {} : { user: settings.user })
      } catch (e) {
        // Did ssh die between the forward and Hello? Then its exit says why, not the closed connection
        const exited = tunnel.exit ?? ((await waitForExit(tunnel, ConnectFailureExitWaitMs)) ? tunnel.exit : null)
        const output = tunnel.lastOutput
        if (this.tunnel === tunnel) this.killHost()
        else tunnel.kill()
        // A busy host is a wait, not a failure: the typed error (and its code) goes on as is, with no console error line
        if (!exited && e instanceof HostBusyError) {
          this.setState({ status: "failed", mode: "local", projectPath: null, message: null })
          throw e
        }
        const message = exited
          ? `The SSH tunnel to ${label} ${describeExit(exited)} before the editor could connect${output}`
          : `The tunnel is up, but connecting to the host through it failed: ${e instanceof Error ? e.message : String(e)}${output}`
        failed(message)
        throw new Error(message)
      }
      // Hello went through a port ssh holds; if ssh is gone now it isn't a tunnel any more, whatever answered
      if (tunnel.exit) {
        const message = `The SSH tunnel to ${label} ${describeExit(tunnel.exit)} right after the editor connected${tunnel.lastOutput}`
        if (this.tunnel === tunnel) this.killHost()
        failed(message)
        throw new Error(message)
      }
      if (this.tunnel === tunnel) this.setState({ status: "running", message: null })
      this.deps.recentRemotes?.add(settings)
      return label
    })
  }

  /**
   * Remote mode without a tunnel: connects to a host at its own address (settings are validated here), with TLS pinned
   * to a fingerprint the user typed or confirmed (or the one pinned earlier), or in plaintext to this computer's
   * loopback only. Any local host or earlier tunnel is stopped first. Resolves with the remote's name (host:port). A
   * certificate that isn't the expected one fails the connect before anything is sent, so before the token; the token
   * goes to the engine connection and nowhere else: not a log line, the state or an error. A connect that succeeded
   * pins the fingerprint (it was the user's to confirm). Failing leaves nothing open.
   */
  connectDirect(settingsInput: unknown, token: unknown): Promise<string> {
    // Checked before anything is stopped
    let settings: ReturnType<typeof parseDirectRemoteSettings>
    try {
      settings = parseDirectRemoteSettings(settingsInput)
    } catch (e) {
      return Promise.reject(e)
    }
    if (typeof token !== "string" || token === "") return Promise.reject(new Error("Enter the host's access token"))
    const label = describeDirect(settings)
    const pinned = settings.tls ? this.deps.pins?.get(settings.host, settings.port) : undefined
    let fingerprint: string | undefined
    if (settings.tls) {
      try {
        if (!this.deps.pins) throw new Error("Pinned fingerprints aren't available")
        fingerprint = requiredFingerprint(settings, pinned)
      } catch (e) {
        return Promise.reject(e)
      }
    }
    return this.serial(async () => {
      await this.stopCurrent(false)
      this.assertCanSpawn()
      this.deps.files.close()
      const launch = this.current.launch + 1
      this.launchedWithExtensions = false
      this.launchedWithPlugins = false
      this.setState({ status: "starting", mode: "remote", direct: true, launch, projectPath: label, message: null, extensionTrust: undefined, pluginTrust: undefined })
      const failed = (message: string): never => {
        this.setState({ status: "failed", mode: "local", projectPath: null, message })
        throw new Error(message)
      }
      try {
        await this.deps.engine.connectTo(settings.port, token, { host: settings.host, tlsFingerprint: fingerprint, ...(settings.user === undefined ? {} : { user: settings.user }) })
      } catch (e) {
        this.deps.engine.close()
        if (this.disposed) throw new CancelledError("Cancelled: the editor is closing")
        if (e instanceof HostBusyError) {
          // A wait, not a failure: the typed error (and its code) goes on as is, with no console error line
          this.setState({ status: "failed", mode: "local", projectPath: null, message: null })
          throw e
        }
        if (e instanceof FingerprintMismatchError) {
          return failed(describeMismatch(label, e.expected, e.actual, pinned !== undefined))
        }
        return failed(`Couldn't connect to ${label}: ${e instanceof Error ? e.message : String(e)}`)
      }
      if (this.disposed) {
        this.deps.engine.close()
        throw new CancelledError("Cancelled: the editor is closing")
      }
      if (fingerprint !== undefined && !pinned) {
        try {
          this.deps.pins?.pin(settings.host, settings.port, fingerprint)
        } catch (e) {
          // Connected, but the pin wasn't kept: say so, the next connect asks again
          this.deps.log?.(`Couldn't save the pin for ${label}: ${e instanceof Error ? e.message : String(e)}`)
        }
      }
      this.setState({ status: "running", message: null })
      this.deps.log?.(`Connected to ${label}${settings.tls ? " with TLS" : " (plaintext, loopback)"}`)
      return label
    })
  }

  /** Stops the open project's host, if any, and launches a new one */
  restartHost(): Promise<void> {
    return this.serial(async () => {
      if (this.isRemote) throw this.remoteHostError("restart")
      const projectPath = this.deps.files.rootPath
      if (projectPath === null) throw new Error("No project is open")
      await this.start(projectPath)
    })
  }

  /**
   * The banner's "Enable extensions": asks the user in the main process's own dialog (extension-trust.ts: always, even
   * for a folder trusted before), and on Trust remembers it for the open project's folder and restarts its host with
   * --editor-extensions. false when the user said Not now: nothing changes and the host keeps running. Local only: a
   * remote host's flag is its operator's.
   */
  enableExtensions(): Promise<boolean> {
    return this.serial(async () => {
      if (this.isRemote) throw new Error("Editor extensions of a remote host are enabled by its operator (the host's --editor-extensions), not from the editor")
      const projectPath = this.deps.files.rootPath
      if (projectPath === null) throw new Error("No project is open")
      const gate = this.deps.extensions
      if (!gate) throw new Error("Editor extensions are not available")
      const launch = await gate.enable(projectPath)
      if (launch === null) return false
      await this.start(projectPath, undefined, async () => launch)
      return true
    })
  }

  /**
   * Forgets the trust given to the open local project's folder. The running host keeps what it loaded (its state says
   * so); its next start passes no flag.
   */
  forgetExtensionTrust(): Promise<void> {
    return this.serial(async () => {
      if (this.isRemote) throw new Error("A remote host's extensions are not trusted by the editor: there is no trust to forget")
      const projectPath = this.deps.files.rootPath
      if (projectPath === null) throw new Error("No project is open")
      const gate = this.deps.extensions
      if (!gate) return
      const state = gate.revoke(projectPath, this.launchedWithExtensions && this.host !== null)
      this.setState({ extensionTrust: state ?? undefined })
    })
  }

  /**
   * The page's "Plugin permission...": asks the user in the main process's own dialog (plugin-trust.ts) and records the
   * answer for the open project's id and folder. The editor's host loads the plugins too when it has --allow-plugins (it
   * calls none of their functions), so a running host whose flag no longer matches the answer is restarted with or
   * without it: Don't allow takes them out of the editor at once, and Allow brings their types in. The next game follows
   * the answer too. false when nothing changed. Local only: a remote host's flag is its operator's.
   */
  reviewPluginTrust(): Promise<boolean> {
    return this.serial(async () => {
      if (this.isRemote) throw new Error("Native plugins of a remote host are allowed by its operator (the host's --allow-plugins), not from the editor")
      const projectPath = this.deps.files.rootPath
      if (projectPath === null) throw new Error("No project is open")
      const gate = this.deps.plugins
      if (!gate) throw new Error("Native plugins are not available")
      const launch = await gate.review(projectPath)
      if (launch === null) return false
      if (this.host !== null && launch.flag !== this.launchedWithPlugins) {
        this.deps.log?.(`Restarting N2EditorHost ${launch.flag ? "with" : "without"} --allow-plugins: the answer about native plugins changed`)
        // start() decides again from the record just written, so the new host's flag and state follow the answer
        await this.start(projectPath)
        return true
      }
      this.setState({ pluginTrust: this.pluginState(launch) })
      return true
    })
  }

  /**
   * Before a play host is started for the open project: whether it gets --allow-plugins (asking first when the project
   * has come to list plugins, or its list changed, and there is no answer for it yet), the same decision the edit host's
   * launch takes. Never for a remote engine. The editor's host is not restarted here (that would end the game being
   * started): when the answer no longer matches the flag it was started with, the state says so (hostAllowed) and the
   * page offers a restart.
   */
  async allowPluginsFor(projectDir: string): Promise<boolean> {
    if (this.isRemote || !this.deps.plugins) return false
    const launch = await this.deps.plugins.forLaunch(projectDir)
    // The project may have been closed (or another opened) while the question was on screen
    if (this.isRemote || this.deps.files.rootPath !== projectDir) return false
    this.setState({ pluginTrust: this.pluginState(launch) })
    return launch.flag
  }

  private pluginState(launch: PluginLaunch): PluginTrustState | undefined {
    return launch.state === null ? undefined : { ...launch.state, hostAllowed: this.launchedWithPlugins }
  }

  /** The decision about the flag; a failure to decide is no flag */
  private async decidePlugins(projectDir: string): Promise<PluginLaunch> {
    try {
      return (await this.deps.plugins?.forLaunch(projectDir)) ?? NoPluginLaunch
    } catch (e) {
      this.deps.log?.(`Couldn't decide about native plugins: ${e instanceof Error ? e.message : String(e)}`)
      return NoPluginLaunch
    }
  }

  /**
   * Shuts the host down: Shutdown, then a kill if it hasn't exited after StopGraceMs. The project stays open. A host
   * still starting is killed at once, without waiting for its launch.
   */
  stopHost(): Promise<void> {
    if (this.isRemote) return Promise.reject(this.remoteHostError("stop"))
    this.cancelLaunch()
    return this.serial(async () => {
      if (this.isRemote) throw this.remoteHostError("stop")
      await this.stopCurrent(true)
      this.setState({ status: "stopped", message: null })
    })
  }

  /**
   * Closes the project and stops its host. A child still being spawned is killed at once, and operations queued
   * before this one spawn nothing.
   */
  closeProject(): Promise<void> {
    this.generation++
    this.cancelLaunch()
    return this.serial(async () => {
      this.killHost()
      this.deps.files.close()
      this.launchedWithExtensions = false
      this.launchedWithPlugins = false
      this.setState({ status: "stopped", mode: "local", projectPath: null, message: null, extensionTrust: undefined, pluginTrust: undefined })
    })
  }

  /**
   * Kills the host now, synchronously: for quitting, where nothing can be awaited. The connection is closed first,
   * so an --exit-on-disconnect host that outlives the kill still exits.
   */
  killHost(): void {
    const host = this.host
    const tunnel = this.tunnel
    this.host = null
    this.tunnel = null
    this.deps.engine.close()
    host?.kill()
    tunnel?.kill()
    this.cancelLaunch()
  }

  /** Kills the child being spawned, if any (a host starting, or --create) */
  private cancelLaunch(): void {
    if (!this.killLaunching) return
    this.launchCancelled = true
    this.killLaunching()
  }

  /**
   * For a page (re)load: kills the host and any child being spawned, and closes the project. Operations queued
   * before it spawn nothing.
   */
  reset(): Promise<void> {
    this.killHost()
    return this.closeProject()
  }

  /**
   * For quitting, synchronous and final: kills the host and any child being spawned (a host starting, --create),
   * and nothing is spawned after it, whatever is still queued
   */
  shutdown(): void {
    this.disposed = true
    this.shutdownSignal.abort()
    this.generation++
    this.killHost()
    this.probeKills.forEach((kill) => kill())
  }

  /** Throws when the editor quit, or the project closed (or the page reloaded) after this operation was queued */
  private assertCanSpawn(): void {
    if (this.disposed) throw new CancelledError("Cancelled: the editor is closing")
    if (this.running !== this.generation) throw new CancelledError()
  }

  private async open(dir: string): Promise<OpenProjectResult> {
    const hostPath = this.deps.settings.require()
    // A host with projects (engine #90) refuses a folder without project.n2proj: say so before stopping anything
    const resolved = path.resolve(dir)
    if ((await this.canCreate(hostPath)) && !this.isProject(resolved)) {
      return notAProject(resolved)
    }
    await this.stopCurrent(false)
    let projectPath: string
    try {
      projectPath = this.deps.files.open(dir)
    } catch (e) {
      this.deps.files.close()
      this.setState({ status: "stopped", projectPath: null, message: null, extensionTrust: undefined, pluginTrust: undefined })
      throw e
    }
    try {
      await this.start(projectPath, hostPath, (dir) => this.deps.extensions?.forOpen(dir) ?? NoExtensionLaunch)
    } catch (e) {
      this.deps.files.close()
      // The host checks too, before its engine starts (exit code 1, "project.n2proj not found: ...")
      if (e instanceof Error && e.message.includes(`${ProjectFileName} not found`)) {
        this.setState({ status: "stopped", projectPath: null, message: null, extensionTrust: undefined, pluginTrust: undefined })
        return notAProject(projectPath, e.message)
      }
      throw e
    }
    this.deps.recent.add(projectPath)
    return { kind: "opened", path: projectPath }
  }

  /**
   * Launches a host for the project and connects to it; any current host is stopped first. decide says whether the
   * host gets --editor-extensions: opening asks the user about an untrusted folder (a dialog), restarting never asks
   * (a folder trusted before gets the flag again, any other does not). --allow-plugins is decided here for every start:
   * a project that lists plugins and has no recorded answer is asked about, any other never.
   */
  private async start(
    projectPath: string,
    hostPath: string = this.deps.settings.require(),
    decide: (projectDir: string) => Promise<ExtensionLaunch> | ExtensionLaunch = (dir) =>
      this.deps.extensions?.forRestart(dir) ?? NoExtensionLaunch
  ): Promise<void> {
    await this.stopCurrent(false)
    // The trust question (if any) comes with no host running; the user may close the project or quit while it is open
    const extensions = await decide(projectPath)
    this.assertCanSpawn()
    const plugins = await this.decidePlugins(projectPath)
    // Checked right before spawning: stopCurrent may have waited for the old host while the editor quit
    this.assertCanSpawn()
    const launch = this.current.launch + 1
    this.setState({
      status: "starting",
      mode: "local",
      launch,
      projectPath,
      message: null,
      extensionTrust: extensions.state ?? undefined,
      pluginTrust: plugins.state === null ? undefined : { ...plugins.state, hostAllowed: plugins.flag },
    })
    this.launchedWithExtensions = extensions.flag
    this.launchedWithPlugins = plugins.flag

    let host: HostProcess
    this.launchedRenderer = this.deps.renderer?.()
    this.launchCancelled = false
    try {
      host = await this.launch({
        hostPath,
        projectDir: projectPath,
        renderer: this.launchedRenderer,
        ...(extensions.flag ? { editorExtensions: true } : {}),
        ...(plugins.flag ? { allowPlugins: true } : {}),
        readyTimeoutMs: this.deps.settings.readyTimeoutMs(),
        onExit: (exit, h) => this.onExit(h, exit),
        onSpawned: (kill) => (this.killLaunching = kill),
      })
    } catch (e) {
      if (this.launchCancelled) {
        this.setState({ status: "stopped", message: null })
        throw new CancelledError("Cancelled: the host was stopped while it started")
      }
      const message = e instanceof Error ? e.message : String(e)
      this.setState({ status: "failed", message })
      throw e
    } finally {
      this.killLaunching = null
    }
    this.host = host
    this.deps.log?.(`N2EditorHost started for ${projectPath} (pid ${host.pid ?? "?"}, port ${host.port})`)

    try {
      await this.deps.engine.connectTo(host.port, host.token)
    } catch (e) {
      // Did it die between its ready line and Hello? Then its exit says why, not the closed connection
      const exited = host.exit ?? ((await waitForExit(host, ConnectFailureExitWaitMs)) ? host.exit : null)
      // A host nobody can talk to is no use; with a token, it would also wait forever for a Hello
      if (!exited) {
        if (this.host === host) this.killHost()
        else host.kill()
      }
      const message = exited
        ? `N2EditorHost ${describeExit(exited)} before the editor could connect${host.lastOutput}`
        : `Couldn't connect to N2EditorHost: ${e instanceof Error ? e.message : String(e)}`
      this.setState({ status: "failed", message })
      throw new Error(message)
    }
    if (this.host === host) this.setState({ status: "running", message: null })
  }

  /** Ends the current host: gracefully (Shutdown, then a kill after StopGraceMs) or with a kill */
  private async stopCurrent(graceful: boolean): Promise<void> {
    const tunnel = this.tunnel
    if (tunnel) {
      // Only the tunnel is ours: no Shutdown is ever sent to a remote host (disconnect()), the connection and ssh are
      // just closed. No longer current: its exit is expected, not reported as the tunnel dying.
      this.tunnel = null
      this.deps.engine.close()
      tunnel.kill()
      await waitForExit(tunnel, this.stopGraceMs)
      return
    }
    const host = this.host
    if (!host) {
      this.deps.engine.close()
      return
    }
    // No longer current: its exit is expected, not reported as a crash
    this.host = null
    if (graceful) {
      this.deps.engine.disconnect()
      if (await waitForExit(host, this.stopGraceMs)) return
    } else {
      this.deps.engine.close()
    }
    host.kill()
    await waitForExit(host, this.stopGraceMs)
  }

  /** The current host ended on its own (a crash, or its session ended) */
  private onExit(host: HostProcess, exit: HostExit): void {
    if (host !== this.host) return
    this.host = null
    this.deps.engine.close()
    const how = exit.code !== null ? `exited with code ${exit.code}` : `was ended by ${exit.signal ?? "a signal"}`
    this.deps.log?.(`N2EditorHost ${how}`)
    this.setState({ status: "exited", message: `N2EditorHost ${how}${host.lastOutput}` })
  }

  /** The tunnel ended on its own (ssh died, the network dropped, the server ended the session) */
  private onTunnelExit(tunnel: TunnelHandle, exit: HostExit, label: string): void {
    if (tunnel !== this.tunnel) return
    this.tunnel = null
    this.deps.engine.close()
    this.deps.log?.(`The SSH tunnel to ${label} ${describeExit(exit)}`)
    this.setState({
      status: "exited",
      message: `The SSH tunnel to ${label} ${describeExit(exit)}${tunnel.lastOutput}`,
    })
  }

  private setState(change: Partial<HostState>): void {
    const next: HostState = { ...this.current, ...change }
    // An undefined extensionTrust or pluginTrust is the key absent (the state is data that crosses IPC and is compared
    // whole in tests)
    if (next.extensionTrust === undefined) delete next.extensionTrust
    if (next.pluginTrust === undefined) delete next.pluginTrust
    this.current = next
    this.deps.publish(this.current)
  }

  private serial<T>(operation: () => Promise<T>): Promise<T> {
    const generation = this.generation
    const run = (): Promise<T> => {
      this.running = generation
      return operation()
    }
    const result = this.queue.then(run, run)
    this.queue = result.catch(() => undefined)
    return result
  }
}
