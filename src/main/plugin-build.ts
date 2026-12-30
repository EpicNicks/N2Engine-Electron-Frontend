// Building the open project's native plugins (C#, C or C++) from the editor: n2build plugins, whose libraries go into the
// folders a host loads them from. A host started afterwards has the new version; the page restarts it.
//
// The rules it keeps:
//  - only for a local project, and only once its user allowed its native plugins: the same question as before a host starts
//    with them (PluginTrust.forBuild). The page can neither answer it nor name a folder, a plugin or a program;
//  - never beside a build of Build Settings, which uses the same build trees;
//  - the page can have a file opened only when the last build named it, it is a source file by its extension (opening a
//    program would run it), and the build's project is still the open one.
import type { IpcMain } from "electron"
import * as fs from "fs"
import * as path from "path"
import type { BuildState, BuildUpdate, HostState, N2BuildLocation, SourcePlace } from "../shared/api"
import { Channels } from "../shared/api"
import type { EditorPage } from "./ipc"
import { handleResult } from "./ipc"
import type { N2BuildRunner } from "./n2build-runner"
import type { BuildGate } from "./plugin-trust"

export const RemotePluginBuildReason =
  "The plugins of a remote project are built on its host, by whoever runs it (n2build plugins), and the host is started again there. This editor does neither."
export const NoPluginsReason = "This project lists no native plugins (build.plugins in project.n2proj)"
export const OtherBuildReason = "A build is running (Build Settings): build the plugins when it has ended"
export const PluginsBuildingReason = "The project's native plugins are being built: build when that has ended"

/** What may be opened: text a person writes. Anything else could be a program */
const SourceExtensions = new Set([
  ".cs", ".csproj", ".props", ".targets", ".c", ".cc", ".cpp", ".cxx", ".h", ".hh", ".hpp", ".hxx", ".inl", ".m", ".mm", ".cmake", ".txt", ".json", ".xml",
])

/** Keeps which files a build named; the runner's onUpdate goes through it */
export class ReportedSources {
  private build = 0
  private files = new Set<string>()

  constructor(private readonly most = 2000) {}

  update({ state, events }: BuildUpdate): void {
    if (state.id !== this.build) {
      this.build = state.id
      this.files = new Set()
    }
    for (const event of events) {
      if (event.type === "diagnostic" && event.file !== undefined && this.files.size < this.most) this.files.add(event.file)
    }
  }

  has(file: string): boolean {
    return this.files.has(file)
  }
}

/** The full path of a file a build named, checked; an Error says why it isn't opened */
export function sourceToOpen(place: unknown, projectDir: string, reported: Pick<ReportedSources, "has">): Required<Pick<SourcePlace, "file">> & SourcePlace {
  const { file, line, column } = (typeof place === "object" && place !== null ? place : {}) as Record<string, unknown>
  if (typeof file !== "string" || !reported.has(file)) throw new Error("The last build named no such file")
  if (!SourceExtensions.has(path.extname(file).toLowerCase())) throw new Error(`Not opened: ${file} is not a source file`)
  const full = path.resolve(projectDir, file)
  if (!fs.statSync(full, { throwIfNoEntry: false })?.isFile()) throw new Error(`Not found: ${full}`)
  const at = (value: unknown): number | undefined => (Number.isInteger(value) && (value as number) >= 1 ? (value as number) : undefined)
  const row = at(line)
  const col = row === undefined ? undefined : at(column)
  return { file: full, ...(row === undefined ? {} : { line: row }), ...(col === undefined ? {} : { column: col }) }
}

/** The address that has Visual Studio Code open a file at a line (vscode://file/C:/game/a.cs:10:5) */
export function codeEditorUrl({ file, line, column }: SourcePlace): string {
  const parts = file.replace(/\\/g, "/").split("/").map((part, i) => (i === 0 && /^[A-Za-z]:$/.test(part) ? part : encodeURIComponent(part)))
  const place = line === undefined ? "" : `:${line}${column === undefined ? "" : `:${column}`}`
  return `vscode://file/${parts.join("/").replace(/^\/+/, "")}${place}`
}

export interface SourceOpenerDeps {
  /** The program that opens an address, by its scheme; "" when there is none (Electron's app.getApplicationNameForProtocol) */
  handlerOf(url: string): string
  openExternal(url: string): Promise<void>
  /** Opens a file with its own program; resolves with "", or with why it couldn't */
  openPath(file: string): Promise<string>
}

/** Opens a source file: in Visual Studio Code at the line when it is installed, else in the program the system has for it */
export async function openSourceFile(place: SourcePlace, deps: SourceOpenerDeps): Promise<void> {
  if (deps.handlerOf("vscode://") !== "") {
    await deps.openExternal(codeEditorUrl(place))
    return
  }
  const problem = await deps.openPath(place.file)
  if (problem !== "") throw new Error(`Couldn't open ${place.file}: ${problem}`)
}

export interface PluginBuildIpcDeps {
  page: EditorPage
  runner: N2BuildRunner
  sources: ReportedSources
  hostState: () => HostState
  locate: () => N2BuildLocation
  plugins: { forBuild(projectDir: string): Promise<BuildGate> }
  /** Why the plugins can't be built now: Build Settings is building, or the plugins are being changed */
  blocked: () => string | null
  open: (place: SourcePlace) => Promise<void>
}

export function registerPluginBuildIpc(ipcMain: IpcMain, deps: PluginBuildIpcDeps): void {
  const { page, runner, sources, hostState, locate, plugins, blocked, open } = deps
  const handle = (channel: string, handler: (...args: unknown[]) => unknown): void => handleResult(ipcMain, channel, page, handler)
  /** The folder the last build was for: its file names are from there */
  let builtDir: string | null = null

  const projectDir = (): string => {
    const host = hostState()
    if (host.mode === "remote") throw new Error(RemotePluginBuildReason)
    if (!host.projectPath) throw new Error("Open a project to build its plugins")
    return host.projectPath
  }

  const refuseIfBlocked = (): void => {
    const reason = blocked()
    if (reason !== null) throw new Error(reason)
  }

  handle(Channels.pluginBuildStart, async (): Promise<BuildState> => {
    const dir = projectDir()
    refuseIfBlocked()
    const location = locate()
    if (location.path === null || location.problem !== null) throw new Error(location.problem ?? "n2build was not found")
    // A build that runs already refuses the new one: nothing is asked for it
    if (!runner.running) {
      const gate = await plugins.forBuild(dir)
      if ("refused" in gate) throw new Error(gate.refused)
      // No plugins, or a list no host takes: forBuild asks nothing about either
      if (!gate.allowPlugins) throw new Error(hostState().pluginTrust?.listError ?? NoPluginsReason)
      // The question may have been on screen while the project was closed, another one opened or a build started
      if (projectDir() !== dir) throw new Error("Not built: the project changed while the question was open")
      refuseIfBlocked()
    }
    const state = runner.startPlugins(location.path, dir)
    builtDir = dir
    return state
  })
  handle(Channels.pluginBuildCancel, (): BuildState => runner.cancel())
  handle(Channels.pluginBuildGetState, (): BuildState => runner.state)
  handle(Channels.pluginBuildOpenSource, async (place): Promise<void> => {
    const dir = projectDir()
    if (dir !== builtDir) throw new Error("The last build was of another project")
    await open(sourceToOpen(place, dir, sources))
  })
}
