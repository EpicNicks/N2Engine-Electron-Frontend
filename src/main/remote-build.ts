// Building on a remote host (engine issue #520, protocol 1.38.0; frontend issue #98): the editor shows a build the HOST
// runs. Same shape as N2BuildRunner (a BuildState, BuildUpdates with the events since the last one, list, doctor, start,
// cancel), but nothing is spawned here: BuildStart asks the host to run n2build on its own machine, and GetBuildState is
// polled for the state and the log lines (the host's own bounded buffer). The page never names a folder or a program:
// a target and a configuration, as with a local build, and the host adds the rest.
//
// The build belongs to the host, not to this connection. When the connection drops the build goes on there: the state
// here says so and polling goes on until the host answers again, and a new connection (list) takes up a build that is
// still running (adopt). Closing the editor stops polling and ends nothing.
//
// An archive (zip or 7z) is made by the host when it has the buildArtifacts capability (protocol 1.40.0), and download() reads
// it in chunks into a file the person chose (remote-download.ts). Build and Run of the web target has the host serve the
// package on its loopback (protocol 1.42.0, the buildServe capability): the build stays running while it serves, and
// servePort is the port the host reported, which game-forward.ts reaches with a second ssh forward. Not offered: Build
// and Run of a native target (the game would open on the host's machine), and opening the output folder (it is a path on
// the host, shown as text in the result).
import type { BuildArtifactInfo, BuildInfo } from "../protocol/protocol.generated"
import { NativeRunReason, OpenBuildGate, RemoteRebuildEngineReason, ServedTarget, closedBuildReason } from "../protocol/remote-build"
import type {
  BuildEvent,
  BuildRequest,
  BuildResult,
  BuildState,
  BuildStatus,
  BuildTargetList,
  BuildUpdate,
  DoctorReport,
  HostBuildDeleteResult,
  HostBuildFiles,
} from "../shared/api"
import { InitialBuildState } from "../shared/api"
import { MaxLogLineLength, checkRequest, isTargetName, parseEvent } from "./n2build-runner"

/** What the runner needs of the engine connection (EngineClient implements it) */
export interface RemoteBuildClient {
  buildList(): Promise<BuildInfo>
  buildDoctor(target: string): Promise<BuildInfo>
  buildStart(target: string, config: string, archive?: string, serve?: boolean): Promise<BuildInfo>
  buildArtifact(buildId: number, offset: number, maxBytes: number): Promise<{ info: BuildArtifactInfo; data: Uint8Array }>
  buildFiles(): Promise<BuildInfo>
  buildDelete(ids: string[]): Promise<BuildInfo>
  buildCancel(): Promise<BuildInfo>
  getBuildState(afterSeq: number): Promise<BuildInfo>
}

export interface RemoteBuildOptions {
  /** Each state change and the events since the previous one (the main process sends them to the page) */
  onUpdate?: (update: BuildUpdate) => void
  /** Whether the connected host has the buildArtifacts capability (default: it has not, so no archive is asked for) */
  artifacts?: () => boolean
  /** Whether the connected host has the buildFiles capability (default: it has not) */
  buildFiles?: () => boolean
  /**
   * Why Build and Run of the web target is not offered now (the host lacks the buildServe capability, or the editor is not
   * connected through ssh, so a served game could not be reached), or null when it is. Default: never offered.
   */
  serveRefusal?: () => string | null
  /** Each change of the port the host serves the game on (null: it does not serve) */
  onServePort?: (port: number | null) => void
  /** How often the host is asked while a build runs (default 500 ms) */
  pollMs?: number
  /** Timers, for tests */
  setTimer?: (run: () => void, ms: number) => unknown
  clearTimer?: (timer: unknown) => void
}

/** Where a downloaded archive goes: begin once, write each chunk in order, then finish (or abort on a failure) */
export interface ArtifactSink {
  begin(name: string, size: number): Promise<void>
  write(chunk: Uint8Array): Promise<void>
  finish(): Promise<void>
  abort(): Promise<void>
}

/** What this editor asks for in one BuildArtifact (the host cuts it to 4 MiB anyway) */
export const ArtifactChunkBytes = 1024 * 1024

/** Why Build and Run is refused when nothing says why (no serveRefusal given) */
export const NoServeReason = "Build and Run is not available on this remote host"

/** The configurations the host accepts: empty (the project's own), debug or release */
const Configs = new Set(["debug", "release"])

const HostStatuses: Record<string, BuildStatus> = {
  idle: "idle",
  running: "running",
  succeeded: "succeeded",
  failed: "failed",
  cancelled: "cancelled",
}

/** The host's own words for why it does not build, or a plain one; never an Error without a reason */
export class HostBuildRefused extends Error {
  constructor(readonly info: BuildInfo) {
    super(info.gate === OpenBuildGate ? info.error ?? "The host refused the build" : closedBuildReason(info))
    this.name = "HostBuildRefused"
  }
}

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e))

export class RemoteBuildRunner {
  private stateValue: BuildState = InitialBuildState
  private pending: BuildEvent[] = []
  private timer: unknown = null
  private polling = false
  private lastSeq = 0
  private cancelled = false
  private result: BuildResult | null = null
  private lostContact = false
  /** The port the host serves the game on (protocol 1.42.0), while it says so; null otherwise */
  private servePortValue: number | null = null

  constructor(
    private readonly client: RemoteBuildClient,
    private readonly options: RemoteBuildOptions = {}
  ) {}

  get state(): BuildState {
    return this.stateValue
  }

  get running(): boolean {
    return this.stateValue.status === "running"
  }

  /** The port on the host's loopback the running build serves the game on, or null */
  get servePort(): number | null {
    return this.servePortValue
  }

  /** Why Build and Run of this target is not offered on this host now, or null */
  runRefusal(target: string): string | null {
    if (target !== ServedTarget) return NativeRunReason
    return this.options.serveRefusal ? this.options.serveRefusal() : NoServeReason
  }

  private setServePort(port: number | null): void {
    if (port === this.servePortValue) return
    this.servePortValue = port
    if (Boolean(this.stateValue.serving) !== (port !== null)) this.publish({ serving: port !== null })
    this.options.onServePort?.(port)
  }

  private publish(patch: Partial<BuildState>, events: BuildEvent[] = []): void {
    this.stateValue = { ...this.stateValue, ...patch }
    this.pending.push(...events)
    const update: BuildUpdate = { state: this.stateValue, events: this.pending }
    this.pending = []
    this.options.onUpdate?.(update)
  }

  /** Adds a warning of the editor's own to build id's log; dropped once a newer build has started */
  warn(id: number, text: string): void {
    if (id !== this.stateValue.id) return
    this.publish({}, [{ type: "warning", text }])
  }

  /** The targets the host's machine can build, or why it builds none (its own words, never a path of this machine) */
  async list(): Promise<BuildTargetList> {
    const info = await this.client.buildList()
    if (info.gate !== OpenBuildGate) {
      return { location: { path: null, source: null, problem: closedBuildReason(info) }, targets: [] }
    }
    if (!info.ok) throw new Error(info.error ?? "The host could not list its targets")
    // n2build's JSON lines as objects: the same parser the local runner uses, so one reading of an event
    const events = (info.events ?? []).map((e) => parseEvent(JSON.stringify(e)))
    const targets = events.find((e): e is Extract<BuildEvent, { type: "targets" }> => e?.type === "targets")
    if (!targets) throw new Error("The host's n2build listed no targets")
    // A build the host runs for this project that this editor did not start (it was closed, or reconnected): take it up
    if (this.stateValue.status === "idle") void this.adopt()
    return { location: { path: "on the host", source: "host", problem: null }, targets: targets.targets }
  }

  /** n2build doctor on the host's machine for the host's open project (a not-ready report is an answer, not an error) */
  async doctor(target: unknown): Promise<DoctorReport> {
    if (!isTargetName(target)) throw new Error("A build target is a lowercase name (letters, digits and -)")
    const info = await this.client.buildDoctor(target)
    if (info.gate !== OpenBuildGate) throw new HostBuildRefused(info)
    if (!info.ok) throw new Error(info.error ?? "The host's doctor reported nothing")
    const events = (info.events ?? []).map((e) => parseEvent(JSON.stringify(e)))
    const report = events.find((e): e is Extract<BuildEvent, { type: "doctor" }> => e?.type === "doctor")
    if (!report) throw new Error("The host's doctor reported nothing")
    const { type: _type, ...rest } = report
    return rest
  }

  /**
   * Asks the host to build one target of its open project. Refused here, before anything is sent: a request the host
   * would not take (Build and Run, an archive, a configuration that is not debug or release). The outcome arrives
   * through onUpdate. Rejects when the host refuses (its gate, or a build already running).
   */
  async start(rawRequest: unknown): Promise<BuildState> {
    if (this.running) throw new Error("A build is already running")
    const request = checkRequest(rawRequest)
    if (request.run) {
      const refusal = this.runRefusal(request.target)
      if (refusal !== null) throw new Error(refusal)
    }
    if (request.archive !== undefined && !(this.options.artifacts?.() ?? false)) {
      throw new Error("This host cannot make an archive: it lacks the buildArtifacts capability (protocol 1.40.0)")
    }
    if (request.config !== undefined && !Configs.has(request.config)) {
      throw new Error("A configuration on a remote host is debug or release")
    }
    // BuildStart has no field for it: sent without it, the host would quietly use its cached player
    if (request.rebuildEngine === true) throw new Error(RemoteRebuildEngineReason)
    // The output is a path on the host: nothing here to open
    const asked: BuildRequest = { target: request.target, run: request.run }
    if (request.config !== undefined) asked.config = request.config
    if (request.archive !== undefined) asked.archive = request.archive

    const info = await this.client.buildStart(request.target, request.config ?? "", request.archive ?? "", request.run)
    if (info.gate !== OpenBuildGate || !info.ok || !info.state) throw new HostBuildRefused(info)

    this.cancelled = false
    this.result = null
    this.lastSeq = 0
    this.lostContact = false
    const id = this.stateValue.id + 1
    this.publish({ status: "running", id, request: asked, step: null, result: null, message: null, serving: false })
    this.schedule(0)
    return this.stateValue
  }

  /**
   * Reads the archive of the host's last build into `sink`, chunk by chunk (the host caps a chunk at 4 MiB). The sink is
   * the main process's file writer for the place the person chose; the host names no path and neither does the page.
   * Rejects, with the sink aborted, when the host refuses, changes the archive in the middle or sends nothing.
   */
  async download(sink: ArtifactSink, progress?: (done: number, total: number) => void): Promise<{ name: string; size: number }> {
    if (!(this.options.artifacts?.() ?? false)) throw new Error("This host cannot send an archive: it lacks the buildArtifacts capability (protocol 1.40.0)")
    let offset = 0
    let buildId = 0
    let name = ""
    let size = 0
    let begun = false
    try {
      for (;;) {
        const { info, data } = await this.client.buildArtifact(buildId, offset, ArtifactChunkBytes)
        if (info.gate !== OpenBuildGate) throw new HostBuildRefused(info as BuildInfo)
        if (!info.ok) throw new Error(info.error ?? "The host sent no archive")
        if (info.name === undefined || info.size === undefined || info.buildId === undefined || info.offset !== offset) {
          throw new Error("The host's answer does not say which part of the archive it is")
        }
        if (!begun) {
          name = info.name
          size = info.size
          buildId = info.buildId
          await sink.begin(name, size)
          begun = true
        } else if (info.name !== name || info.size !== size || info.buildId !== buildId) {
          throw new Error("The archive changed on the host while it was downloaded")
        }
        if (data.length > 0) await sink.write(data)
        offset += data.length
        progress?.(offset, size)
        if (offset >= size) break
        if (data.length === 0) throw new Error("The host sent nothing before the end of the archive")
      }
      await sink.finish()
      return { name, size }
    } catch (e) {
      if (begun) await sink.abort().catch(() => undefined)
      throw e
    }
  }

  /** What the host's builds left, or the host's own reason why it will not say (a closed gate, the owner's alone, ...) */
  async files(): Promise<HostBuildFiles> {
    if (!(this.options.buildFiles?.() ?? false)) throw new Error("This host cannot list its build files: it lacks the buildFiles capability (protocol 1.41.0)")
    return this.filesOf(await this.client.buildFiles())
  }

  /** Deletes entries of files() on the host by their ids; the host matches them again, so a made-up id deletes nothing */
  async deleteFiles(rawIds: unknown): Promise<HostBuildDeleteResult> {
    if (!(this.options.buildFiles?.() ?? false)) throw new Error("This host cannot delete build files: it lacks the buildFiles capability (protocol 1.41.0)")
    if (!Array.isArray(rawIds) || rawIds.length === 0 || rawIds.length > 200 || !rawIds.every((id) => typeof id === "string" && id !== "" && id.length <= 512)) {
      throw new Error("Choose between 1 and 200 build files to delete")
    }
    const info = await this.client.buildDelete([...new Set(rawIds as string[])])
    if (info.gate !== OpenBuildGate || !info.ok) throw new HostBuildRefused(info)
    return { deleted: info.deleted ?? [], failed: info.failed ?? [], list: this.filesOf(info) }
  }

  private filesOf(info: BuildInfo): HostBuildFiles {
    if (info.gate !== OpenBuildGate || !info.ok) throw new HostBuildRefused(info)
    const files = (info.files ?? []) as HostBuildFiles["files"]
    return { files, totalBytes: info.totalBytes ?? files.reduce((sum, f) => sum + f.size, 0) }
  }

  /** Takes up a build the host is running that this editor has not followed (a reconnect, a restarted editor) */
  async adopt(): Promise<void> {
    if (this.running) return
    let info: BuildInfo
    try {
      info = await this.client.getBuildState(0)
    } catch {
      return
    }
    const host = info.gate === OpenBuildGate ? info.state : undefined
    if (!host || host.status !== "running" || this.running) return
    this.cancelled = false
    this.result = null
    this.lastSeq = 0
    this.lostContact = false
    const request: BuildRequest = { target: host.target, run: false }
    if (host.config !== "") request.config = host.config
    this.publish(
      { status: "running", id: this.stateValue.id + 1, request, step: null, result: null, message: null, serving: false },
      [{ type: "warning", text: "A build already running on the host was found; its log follows from the start" }]
    )
    this.schedule(0)
  }

  /** Asks the host to end the running build and what it started; the state ends cancelled when the host says so */
  async cancel(): Promise<BuildState> {
    if (!this.running) return this.stateValue
    this.cancelled = true
    try {
      const info = await this.client.buildCancel()
      if (info.gate !== OpenBuildGate) throw new HostBuildRefused(info)
    } catch (e) {
      this.cancelled = false
      throw e
    }
    // Do not wait for the poll: the host ends the tree, and the next answer says cancelled
    this.schedule(0)
    return this.stateValue
  }

  /** Stops polling (the editor quits, or the connection is closed on purpose). The host's build goes on. */
  shutdown(): void {
    this.clear()
    this.setServePort(null)
  }

  private clear(): void {
    if (this.timer !== null) {
      ;(this.options.clearTimer ?? ((t) => clearTimeout(t as NodeJS.Timeout)))(this.timer)
      this.timer = null
    }
  }

  private schedule(ms: number): void {
    this.clear()
    const set = this.options.setTimer ?? ((run, delay) => setTimeout(run, delay))
    this.timer = set(() => {
      this.timer = null
      void this.poll()
    }, ms)
  }

  /** One GetBuildState; reschedules itself while the build runs. Never overlaps itself. */
  private async poll(): Promise<void> {
    if (this.polling || !this.running) return
    this.polling = true
    let again = this.options.pollMs ?? 500
    try {
      const info = await this.client.getBuildState(this.lastSeq)
      if (this.lostContact) {
        this.lostContact = false
        this.publish({}, [{ type: "warning", text: "Reached the host again" }])
      }
      if (info.gate !== OpenBuildGate || !info.state) {
        this.setServePort(null)
        this.publish({ status: "failed", message: `The host stopped building: ${closedBuildReason(info)}` })
        return
      }
      const host = info.state
      if (host.firstSeq > this.lastSeq + 1 && this.lastSeq > 0) {
        this.publish({}, [{ type: "warning", text: `${host.firstSeq - this.lastSeq - 1} lines of the log were dropped by the host` }])
      }
      for (const line of host.lines) this.takeLine(line.text)
      if (host.lines.length > 0) this.lastSeq = host.lines[host.lines.length - 1].seq
      const status = HostStatuses[host.status] ?? "failed"
      // More lines than one answer holds: ask again at once, also after the build ended (read all before settling)
      const more = host.lines.length > 0 && host.nextSeq > this.lastSeq + 1
      if (status === "running") {
        this.setServePort(servedPortOf(host))
        this.schedule(more ? 0 : again)
        return
      }
      if (more) {
        this.schedule(0)
        return
      }
      this.settle(status, host.error ?? null, host.exitCode)
    } catch (e) {
      // The connection dropped or the host did not answer: the build goes on there, so keep asking. A served game ends
      // with the session that started it: its forward goes, and comes back if the host still says it serves.
      this.setServePort(null)
      if (!this.lostContact) {
        this.lostContact = true
        this.publish({}, [{ type: "warning", text: `Lost contact with the host (${messageOf(e)}); its build goes on there` }])
      }
      this.schedule(Math.max(again, 1000))
    } finally {
      this.polling = false
    }
  }

  /** One log line of the host: an n2build event when it is one, else a plain line */
  private takeLine(raw: string): void {
    const text = raw.replace(/\r$/, "")
    if (text === "") return
    const event = parseEvent(text)
    if (event === null) {
      this.publish({}, [{ type: "log", stream: "stdout", text: text.slice(0, MaxLogLineLength) }])
      return
    }
    if (event.type === "result") this.result = event
    const patch: Partial<BuildState> =
      event.type === "step" ? { step: { id: event.id, title: event.title } } : event.type === "result" ? { result: event } : {}
    this.publish(patch, [event])
  }

  private settle(status: BuildStatus, error: string | null, exitCode: number | undefined): void {
    this.setServePort(null)
    const result = this.result
    if (this.cancelled || status === "cancelled") {
      this.publish({ status: "cancelled", result, message: "Cancelled" })
    } else if (result !== null) {
      this.publish({ status: result.ok ? "succeeded" : "failed", result, message: result.ok ? null : result.error ?? null })
    } else if (status === "succeeded") {
      this.publish({ status: "failed", result: null, message: "n2build ended without a result" })
    } else {
      this.publish({
        status: "failed",
        result: null,
        message: error ?? (exitCode !== undefined ? `n2build exited with code ${exitCode}` : "n2build ended without a result"),
      })
    }
  }
}

/** The port a running host build serves on: only a whole number from 1 to 65535 the host reported with serving */
export function servedPortOf(state: { serving?: boolean; servePort?: number }): number | null {
  const port = state.servePort
  return state.serving === true && typeof port === "number" && Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null
}
