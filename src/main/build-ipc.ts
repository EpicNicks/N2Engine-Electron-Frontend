// The Build Settings panel's IPC (Channels.build*): n2build list, doctor, build, run and cancel, for the open local
// project, and, for a remote host that has the remoteBuild capability (protocol 1.38.0), the same panel over the host's
// build commands (remote-build.ts): the host runs n2build on its own machine and the editor shows the result. The page
// never names a folder or a program: the project is the one the editor opened (on a remote host, the host's), and n2build
// is the one the editor found, or the host's. Updates go to the page batched, so a compiler's output does not flood it.
// After a Build that asked for it, the folder holding what n2build reported it built is opened (BuildFolderOpener).
// A project that lists native plugins is built (or built and run) only when the user allowed them (plugin-trust.ts):
// the same question as before a host starts, asked by the main process; a refusal is the Build's error, and an Allow
// gives n2build --allow-plugins, without which it refuses such a project.
// A web game a remote host serves (protocol 1.42.0) is reached through game-forward.ts; the page opens or copies its
// address and asks to reconnect, and never names an address or a port itself.
import type { IpcMain } from "electron"
import * as fs from "fs"
import * as path from "path"
import type { BuildEvent, BuildResult, BuildState, BuildTargetList, BuildUpdate, DoctorReport, GameForwardState, HostState, N2BuildLocation } from "../shared/api"
import { Channels, InitialGameForwardState } from "../shared/api"
import type { ReachingForward } from "./game-reach"
import { type GameReach, isGameReach } from "../protocol/remote-build"
import { EditorPage, handleResult } from "./ipc"
import { N2BuildRunner, checkRequest, listTargets } from "./n2build-runner"
import type { BuildPolicy } from "./build-policy"
import { downloadBuildArchive, type DownloadDeps } from "./remote-download"
import type { RemoteBuildRunner } from "./remote-build"
import { BuildGate, readProjectPlugins } from "./plugin-trust"

/** Why the editor does not build: the reason the panel shows instead of the Build button */
export const RemoteBuildReason =
  "Builds run on this machine, from the project folder on its disk. This editor is connected to a remote host, so its project is not here: build on the machine that has the project (n2build, or an editor opened there)."
export const NoProjectReason = "Open a project to build it"

/** The open local project's folder, or why there is none to build */
export function buildableProject(host: HostState): { projectDir: string } | { reason: string } {
  if (host.mode === "remote") return { reason: RemoteBuildReason }
  if (!host.projectPath) return { reason: NoProjectReason }
  return { projectDir: host.projectPath }
}

/** Collects updates and hands them on at most every intervalMs: the latest state, every event in order */
export class UpdateBatcher {
  private events: BuildEvent[] = []
  private state: BuildState | null = null
  private timer: ReturnType<typeof setTimeout> | null = null

  constructor(
    private readonly send: (update: BuildUpdate) => void,
    private readonly intervalMs = 100
  ) {}

  push(update: BuildUpdate): void {
    const statusChanged = this.state?.status !== update.state.status || this.state?.id !== update.state.id
    this.state = update.state
    this.events.push(...update.events)
    // A build that starts or ends is sent at once (with what came before it), so the buttons follow without a delay
    if (statusChanged || update.state.status !== "running") {
      this.flush()
      return
    }
    this.timer ??= setTimeout(() => this.flush(), this.intervalMs)
  }

  flush(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
    if (this.state === null) return
    const update: BuildUpdate = { state: this.state, events: this.events }
    this.events = []
    this.send(update)
  }
}

/** The part of Electron's shell that shows a build's folder (a test gives fakes) */
export interface FolderShell {
  /** Opens a folder; resolves with "", or with why it couldn't */
  openPath(folder: string): Promise<string>
  /** Opens the folder a file is in, with the file selected */
  showItemInFolder(file: string): void
}

export interface BuildFolderDeps {
  shell: FolderShell
  /** Adds a line to that build's log (N2BuildRunner.warn) */
  warn: (buildId: number, text: string) => void
  /** What a path is on disk; rejects when it is not there (default: fs.promises.stat) */
  stat?: (file: string) => Promise<{ isFile(): boolean; isDirectory(): boolean }>
}

/**
 * "Open containing folder after build": once a Build that asked for it has succeeded, shows what it built, once. The
 * path is the one n2build reported in its result, never one from the page: the archive is selected in its folder, or
 * else the package folder is opened. A failure is said in the build's log; the build stays succeeded.
 */
export class BuildFolderOpener {
  /** The newest succeeded build already dealt with: later updates of it open nothing */
  private handled = 0

  constructor(private readonly deps: BuildFolderDeps) {}

  /** Takes every update of the runner; resolves once there is nothing left to do for it */
  async update({ state }: BuildUpdate): Promise<void> {
    const { id, status, request, result } = state
    if (status !== "succeeded" || id <= this.handled) return
    this.handled = id
    if (request?.openFolder !== true || request.run || !result?.ok) return
    try {
      await this.open(result)
    } catch (e) {
      this.deps.warn(id, `Couldn't open the containing folder: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  private async open(result: BuildResult): Promise<void> {
    const target = result.archive ?? result.output
    if (!target) throw new Error("n2build reported no output path")
    if (!path.isAbsolute(target)) throw new Error(`Not a full path: ${target}`)
    const found = await (this.deps.stat ?? fs.promises.stat)(target)
    if (result.archive !== undefined) {
      // showItemInFolder reports nothing, so a missing archive is found out here
      if (!found.isFile()) throw new Error(`Not a file: ${target}`)
      this.deps.shell.showItemInFolder(target)
      return
    }
    // openPath on a file would launch it: only a folder is opened
    if (!found.isDirectory()) throw new Error(`Not a folder: ${target}`)
    const problem = await this.deps.shell.openPath(target)
    if (problem !== "") throw new Error(problem)
  }
}

export interface BuildIpcDeps {
  page: EditorPage
  runner: N2BuildRunner
  /** The project session's host state: the open project and whether the host is local */
  hostState: () => HostState
  /** Where n2build is now (settings.json, N2BUILD_PATH, beside the host) */
  locate: () => N2BuildLocation
  /**
   * The native plugin question before a build (PluginTrust.forBuild): why not to build, or whether n2build gets
   * --allow-plugins. Without it a project that lists plugins is never built: nothing would have asked.
   */
  plugins?: { forBuild(projectDir: string): Promise<BuildGate> }
  /**
   * Builds on a remote host: the runner that follows the host's build, and whether the connected host has the
   * remoteBuild capability. Without it, or with a host that lacks the capability, a remote host is refused as before
   * (RemoteBuildReason). The host decides about native plugins (its own --allow-plugins): the editor's trust question is
   * for builds on this machine.
   */
  remote?: {
    runner: RemoteBuildRunner
    supported: () => boolean
    /** Saves the host's archive: the person's native dialog for the file, and showing it afterwards (without it no download) */
    download?: Pick<DownloadDeps, "chooseFile" | "reveal" | "files">
  }
  /** Why no build of this machine's may start now: the project's native plugins are being built, in the same trees */
  blocked?: () => string | null
  /** The owner's settings for builds an AI agent asks for (the page shows and changes them) */
  policy?: BuildPolicy
  /**
   * The forward to a web game the remote host serves, and how its address is opened (the system browser) and copied.
   * The address is always the forward's own, http://127.0.0.1:<port>/ on this machine.
   */
  game?: {
    forward: Pick<ReachingForward, "state" | "address" | "reconnect">
    openExternal(url: string): Promise<void>
    copy(text: string): void
    /** Reach the game for the connected remote: what it is, and choosing it (a served game moves to it) */
    reach?: { get(): GameReach; set(reach: GameReach): GameReach }
  }
}

/** Why a project that lists plugins isn't built by an editor that has nothing to ask with */
export const NoPluginGateReason =
  "Not built: this project lists native plugins, and this editor has no way to ask whether they may be built and run"

export function registerBuildIpc(ipcMain: IpcMain, deps: BuildIpcDeps): void {
  const { page, runner, hostState, locate, plugins, remote, policy, game, blocked } = deps
  /** The remote runner when this editor is connected to a remote host that builds (it has the capability) */
  const onHost = (): RemoteBuildRunner | null => (hostState().mode === "remote" && remote?.supported() ? remote.runner : null)
  const handle = (channel: string, handler: (...args: unknown[]) => unknown): void => handleResult(ipcMain, channel, page, handler)

  /** n2build, or an error saying why it can't be used */
  const script = (): string => {
    const location = locate()
    if (location.path === null || location.problem !== null) throw new Error(location.problem ?? "n2build was not found")
    return location.path
  }
  const projectDir = (): string => {
    const project = buildableProject(hostState())
    if ("reason" in project) throw new Error(project.reason)
    return project.projectDir
  }
  /** What the project's native plugins say about building it */
  const pluginGate = async (dir: string): Promise<BuildGate> => {
    if (plugins) return plugins.forBuild(dir)
    return readProjectPlugins(dir).names.length > 0 ? { refused: NoPluginGateReason } : { allowPlugins: false }
  }

  handle(Channels.buildList, async (): Promise<BuildTargetList> => {
    const host = onHost()
    if (host) return host.list()
    // With a remote host that cannot build the targets still come from this machine's n2build when it has one; building is refused
    const location = locate()
    return listTargets(runner, location)
  })
  handle(Channels.buildDoctor, async (target): Promise<DoctorReport> => {
    const host = onHost()
    return host ? host.doctor(target) : runner.doctor(script(), target, projectDir())
  })
  handle(Channels.buildStart, async (request): Promise<BuildState> => {
    const host = onHost()
    if (host) return host.start(request)
    const refuseWhileBlocked = (): void => {
      const reason = blocked?.() ?? null
      if (reason !== null) throw new Error(reason)
    }
    refuseWhileBlocked()
    const n2build = script()
    const dir = projectDir()
    // With a build already running, runner.start refuses the new one: nothing is asked for it
    let allowPlugins = false
    if (runner.state.status !== "running") {
      checkRequest(request) // a request n2build won't get is refused before anything is asked
      const gate = await pluginGate(dir)
      if ("refused" in gate) throw new Error(gate.refused)
      allowPlugins = gate.allowPlugins
      // The question may have been on screen while the project was closed or another one opened
      if (projectDir() !== dir) throw new Error("Not built: the project changed while the question was open")
      refuseWhileBlocked()
    }
    return runner.start(n2build, request, dir, allowPlugins)
  })
  handle(Channels.buildCancel, async (): Promise<BuildState> => {
    const host = onHost()
    return host ? host.cancel() : runner.cancel()
  })
  let downloading = false
  handle(Channels.buildDownload, async () => {
    const host = onHost()
    if (!host || !remote?.download) throw new Error("There is no remote build whose archive could be downloaded")
    const result = host.state.status === "succeeded" ? host.state.result : null
    if (!result?.archive) throw new Error("The last build made no archive: choose an archive format and build again")
    if (downloading) throw new Error("An archive is already being downloaded")
    downloading = true
    try {
      return await downloadBuildArchive({ runner: host, ...remote.download })
    } finally {
      downloading = false
    }
  })
  // The remote host's build files (protocol 1.41.0): listed for the person, deleted only on their click and only by the
  // ids the list gave; an agent has neither (agent-endpoint.ts does not allow BuildFiles or BuildDelete)
  handle(Channels.buildFiles, async () => {
    const host = onHost()
    if (!host) throw new Error("There are no remote build files: this editor is not connected to a remote host that builds")
    return host.files()
  })
  handle(Channels.buildDeleteFiles, async (ids) => {
    const host = onHost()
    if (!host) throw new Error("There are no remote build files: this editor is not connected to a remote host that builds")
    return host.deleteFiles(ids)
  })
  handle(Channels.buildPolicyGet, () => {
    if (!policy) throw new Error("This editor keeps no build policy")
    return policy.state
  })
  handle(Channels.buildPolicySet, (patch) => {
    if (!policy) throw new Error("This editor keeps no build policy")
    if (typeof patch !== "object" || patch === null) throw new Error("the patch must be an object")
    const { adminsMayBuild, revoked } = patch as { adminsMayBuild?: boolean; revoked?: false }
    return policy.apply({ adminsMayBuild, revoked })
  })
  handle(Channels.buildGameGet, (): GameForwardState => game?.forward.state ?? InitialGameForwardState)
  handle(Channels.buildGameOpen, async (): Promise<void> => {
    if (!game) throw new Error("No game is being served")
    await game.openExternal(game.forward.address())
  })
  handle(Channels.buildGameCopy, (): void => {
    if (!game) throw new Error("No game is being served")
    game.copy(game.forward.address())
  })
  handle(Channels.buildGameReconnect, (): GameForwardState => {
    if (!game) throw new Error("No game is being served")
    return game.forward.reconnect()
  })
  handle(Channels.buildGameReachGet, (): GameReach => {
    if (!game?.reach) throw new Error("This editor reaches a served game one way only")
    return game.reach.get()
  })
  handle(Channels.buildGameReachSet, (reach): GameReach => {
    if (!game?.reach) throw new Error("This editor reaches a served game one way only")
    if (!isGameReach(reach)) throw new Error("Reach the game is Separate connection or Through the editor")
    return game.reach.set(reach)
  })
  handle(Channels.buildGetState, (): BuildState => {
    const host = onHost()
    return host && host.state.status !== "idle" ? host.state : runner.state
  })
}

/** The runner's onUpdate for the main process: batched, then sent to the editor page */
export function pageUpdates(page: EditorPage, intervalMs = 100, channel: string = Channels.buildUpdate): UpdateBatcher {
  return new UpdateBatcher((update) => page.getEditor()?.send(channel, update), intervalMs)
}
