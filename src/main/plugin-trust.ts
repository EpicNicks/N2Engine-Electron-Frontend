// Trust for a project's native plugins (engine #480, design native-plugins section 4). A plugin is a native library that
// runs inside the editor host with the user's full rights. The host loads none unless it is started with
// --allow-plugins, and this is the only place in the editor that decides to pass that flag:
//
//   - only for a LOCAL project (a remote host's flag is its operator's; nothing here is asked for a remote engine);
//   - only when project.n2proj lists plugins (build.plugins);
//   - only after the user allowed them for THAT project in THAT folder, with THAT plugin list: the answer is asked before
//     the first host that would get the flag, and kept in the editor's user data, keyed on the project's id and the
//     folder's real path (trustKey), with the list it was given for (sorted names), so a change of any of the three asks
//     again and nothing a project holds can say "allowed";
//   - "Don't allow" is an answer too: it is remembered, the hosts start without the flag, and the user can change it.
//
// A change of the library files is not noticed: the answer is about the project in its folder and the plugins it lists.
// No library is ever opened, read or hashed here. Node only (no Electron): the dialog is a function given to PluginTrust
// (plugin-prompt.ts), so everything is unit tested.
import * as fs from "fs"
import * as path from "path"
import type { PluginTrustState } from "../shared/api"
import { trustKey } from "./extension-trust"

// ==================== The project's list ====================

/**
 * The host's limits (engine ProjectPlugins.hpp): at most 64 plugins, names of letters, digits, '-' and '_' that are not
 * reserved (reservedPluginNameReason)
 */
export const MaxProjectPlugins = 64
const PluginName = /^[A-Za-z0-9_-]{1,64}$/
const ProjectId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
/**
 * The library names the host refuses as plugin names (engine PluginRegistry::ReservedLibraryNames, owner decision 6),
 * lower-case: a plugin's library would shadow them beside a packaged game. Kept equal to the engine's list.
 */
export const ReservedLibraryNames: ReadonlySet<string> = new Set([
  // Windows
  "advapi32", "bcrypt", "cfgmgr32", "comctl32", "comdlg32", "crypt32", "d3d9", "d3d11", "d3d12",
  "d3dcompiler_47", "dbgcore", "dbghelp", "dinput8", "dsound", "dwmapi", "dxcompiler", "dxgi", "dxil", "gdi32",
  "glu32", "hid", "imm32", "iphlpapi", "kernel32", "kernelbase", "msvcp140", "msvcp140_1", "msvcp140_2",
  "msvcrt", "ntdll", "ole32", "oleaut32", "opengl32", "secur32", "setupapi", "shell32", "shlwapi", "ucrtbase",
  "user32", "userenv", "uxtheme", "vcruntime140", "vcruntime140_1", "version", "vulkan-1", "winhttp", "wininet",
  "winmm", "ws2_32", "xinput1_3", "xinput1_4", "xinput9_1_0",
  // Linux and Android
  "c", "dl", "egl", "gcc_s", "gl", "libc", "libdl", "libm", "libpthread", "m", "pthread", "rt", "vulkan", "x11",
  // What a player is packaged with (OpenAL, PhysX)
  "openal", "openal32", "physx_64", "physxcommon_64", "physxcooking_64", "physxdevice64", "physxfoundation_64",
  "physxgpu_64", "soft_oal",
])

/**
 * Why the host refuses a name made of a plugin name's characters (engine PluginRegistry::ReservedNameReason, compared
 * without case), in its words; null when it doesn't
 */
export function reservedPluginNameReason(name: string): string | null {
  const lower = name.toLowerCase()
  if (/^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/.test(lower)) {
    return "it is a Windows device name (CON, PRN, AUX, NUL, COM0-COM9, LPT0-LPT9), which no file can be called"
  }
  if (ReservedLibraryNames.has(lower)) {
    return "it is the name of a system or engine library, which the plugin's library would shadow beside a packaged game"
  }
  return null
}

/** A project.n2proj larger than this isn't read (and so its host is not given the flag) */
export const MaxProjectFileBytes = 4 * 1024 * 1024

/** What the editor needs to know of project.n2proj before it starts a host */
export interface ProjectPlugins {
  /** projectId, lower-case; null when the file has none (or can't be read) */
  projectId: string | null
  /** build.plugins, in order; empty with a listError */
  names: string[]
  /** Why build.plugins can't be used, by the host's own rules (it then loads none); null otherwise */
  listError: string | null
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)

/**
 * The id and the plugin list of <projectDir>/project.n2proj, read only: the editor never writes the project file. A file
 * that is missing or isn't a JSON object lists nothing (the host refuses to open such a project anyway).
 */
export function readProjectPlugins(projectDir: string): ProjectPlugins {
  const none: ProjectPlugins = { projectId: null, names: [], listError: null }
  const file = path.join(projectDir, "project.n2proj")
  let parsed: unknown
  try {
    const stat = fs.statSync(file)
    if (!stat.isFile()) return none
    if (stat.size > MaxProjectFileBytes) return { ...none, listError: "project.n2proj is too large to read" }
    parsed = JSON.parse(fs.readFileSync(file, "utf-8").replace(/^﻿/, ""))
  } catch {
    return none
  }
  if (!isObject(parsed)) return none
  const id = typeof parsed.projectId === "string" && ProjectId.test(parsed.projectId) ? parsed.projectId.toLowerCase() : null
  const result = (names: string[], listError: string | null = null): ProjectPlugins => ({ projectId: id, names, listError })

  const build = parsed.build
  if (build === undefined || build === null) return result([])
  if (!isObject(build)) return result([], "build: not an object")
  const plugins = build.plugins
  if (plugins === undefined || plugins === null) return result([])
  if (!Array.isArray(plugins)) return result([], "build.plugins: not an array")
  if (plugins.length > MaxProjectPlugins) return result([], `build.plugins: more than ${MaxProjectPlugins} plugins`)
  const names: string[] = []
  const seen = new Set<string>()
  for (const entry of plugins) {
    const reserved = typeof entry === "string" ? reservedPluginNameReason(entry) : null
    if (reserved !== null) return result([], `build.plugins: '${entry}' can't be a plugin's name: ${reserved}`)
    if (typeof entry !== "string" || !PluginName.test(entry)) {
      return result([], "build.plugins: an entry is not a plugin name (letters, digits, '-' and '_', at most 64)")
    }
    // Compared without case, as the host does (the folders are, on Windows)
    if (seen.has(entry.toLowerCase())) return result([], `build.plugins: '${entry}' is listed twice`)
    seen.add(entry.toLowerCase())
    names.push(entry)
  }
  return result(names)
}

// ==================== The record ====================

/** A plugin list as an answer keeps it: sorted, so that reordering the list is no change */
export function sortedNames(names: readonly string[]): string[] {
  return [...names].sort()
}

/** Whether an answer given for `answered` holds for the list the project has now (the same names, in any order) */
export function sameList(answered: readonly string[], current: readonly string[]): boolean {
  const a = sortedNames(answered)
  const b = sortedNames(current)
  return a.length === b.length && a.every((name, i) => name === b[i])
}

/** One answer of the user: for this project id in this folder */
export interface PluginAnswer {
  /** The project's id, lower-case */
  projectId: string
  /** trustKey of the folder */
  key: string
  allowed: boolean
  /** The names listed when the user answered, sorted: the answer holds only while the project lists exactly these */
  plugins: string[]
  /** ISO time of the answer */
  at: string
}

/** The most answers remembered; the oldest go first (and are then asked again) */
export const MaxPluginAnswers = 200

/**
 * The user's answers: a JSON file in the editor's user data folder, which no project can reach and only the main process
 * writes, after a dialog. A missing, unreadable or malformed file holds no answer, so nothing is allowed.
 */
export class PluginTrustStore {
  constructor(
    private readonly file: string,
    private readonly platform: NodeJS.Platform = process.platform
  ) {}

  private read(): PluginAnswer[] {
    let parsed: unknown
    try {
      parsed = JSON.parse(fs.readFileSync(this.file, "utf-8"))
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") console.error("Error reading plugin trust:", err)
      return []
    }
    const list = isObject(parsed) ? parsed.answers : undefined
    if (!Array.isArray(list)) return []
    const answers: PluginAnswer[] = []
    for (const item of list) {
      if (!isObject(item)) continue
      const { projectId, key, allowed, plugins, at } = item
      // Anything but a real boolean is no answer: "false" must never read as allowed
      if (typeof projectId !== "string" || projectId === "" || typeof key !== "string" || key === "") continue
      if (typeof allowed !== "boolean") continue
      answers.push({
        projectId: projectId.toLowerCase(),
        key,
        allowed,
        plugins: Array.isArray(plugins) ? plugins.filter((p): p is string => typeof p === "string") : [],
        at: typeof at === "string" ? at : "",
      })
    }
    return answers.slice(-MaxPluginAnswers)
  }

  /** The answer for this project id in exactly this folder; null when there is none (the question is then asked) */
  answerFor(dir: string, projectId: string): PluginAnswer | null {
    const key = trustKey(dir, this.platform)
    if (key === null) return null
    const id = projectId.toLowerCase()
    // The last one wins, should a hand-edited file hold two for a folder
    const forFolder = this.read().filter((a) => a.key === key)
    const last = forFolder[forFolder.length - 1]
    return last !== undefined && last.projectId === id ? last : null
  }

  /**
   * Records the answer. A folder holds one answer: another project id's in the same folder is replaced, so going back
   * to it asks again. Throws when the answer cannot be saved. The file is written whole to a temporary file beside it
   * and renamed over it, so a crash midway leaves the answers as they were, never a cut file (which would hold none).
   */
  record(dir: string, projectId: string, allowed: boolean, plugins: readonly string[], now: Date = new Date()): void {
    const key = trustKey(dir, this.platform)
    if (key === null) throw new Error(`Not a folder that can be remembered: ${dir}`)
    const others = this.read().filter((a) => a.key !== key)
    const answers = [
      ...others,
      { projectId: projectId.toLowerCase(), key, allowed, plugins: sortedNames(plugins), at: now.toISOString() },
    ].slice(-MaxPluginAnswers)
    fs.mkdirSync(path.dirname(this.file), { recursive: true })
    const temp = PluginTrustStore.tempFile(this.file)
    try {
      fs.writeFileSync(temp, JSON.stringify({ version: 1, answers }), "utf-8")
      fs.renameSync(temp, this.file)
    } catch (e) {
      fs.rmSync(temp, { force: true })
      throw e
    }
  }

  /** The temporary file record writes before it renames it over the record */
  static tempFile(file: string): string {
    return `${file}.${process.pid}.tmp`
  }
}

// ==================== The decision ====================

/** What launching a host for a project does about plugins, and what to tell the page */
export interface PluginLaunch {
  /** Start the host with --allow-plugins */
  flag: boolean
  /** For the page (HostState.pluginTrust, less what the running host was given); null when the project lists none */
  state: Omit<PluginTrustState, "hostAllowed"> | null
}

export const NoPluginLaunch: PluginLaunch = Object.freeze({ flag: false, state: null })

/** What a build of the project does about plugins: not built (why), or built, with --allow-plugins for n2build or without */
export type BuildGate = { refused: string } | { allowPlugins: boolean }

/** The record's decision for the project as it is now, and what it was read from */
interface Decided {
  project: ProjectPlugins
  /** The list of a recorded answer that no longer holds (the project's list changed since); null otherwise */
  previous: string[] | null
  launch: PluginLaunch
}

/** What the user is asked */
export interface PluginQuestion {
  projectDir: string
  plugins: string[]
  /**
   * The user asked to see or change the answer (Plugin permission...): the dialog has a Cancel that changes nothing.
   * false for the question asked before a host starts or a build, which closing answers with Don't allow.
   */
  review: boolean
  /** The answer being reviewed; null when there is none that holds (the first question, or the list changed) */
  current: "allowed" | "declined" | null
  /** The list of an earlier answer that no longer holds because the project's list changed; null otherwise */
  previous: string[] | null
}

export interface PluginTrustDeps {
  store: Pick<PluginTrustStore, "answerFor" | "record">
  /** For the folder's real path (trustKey); defaults to process.platform */
  platform?: NodeJS.Platform
  /** Defaults to readProjectPlugins */
  read?: (projectDir: string) => ProjectPlugins
  /**
   * Asks the user (a native dialog the page cannot answer for them): true for Allow, false for Don't allow, null when
   * a review was cancelled. A rejection is no answer: nothing is recorded and no flag is passed.
   */
  ask(question: PluginQuestion): Promise<boolean | null>
  log?: (message: string) => void
}

/** The dialog's words: what the project lists, what allowing means, and how long the answer holds */
export function pluginPromptText(question: PluginQuestion): { message: string; detail: string } {
  const count = question.plugins.length
  const shown = question.plugins.slice(0, 16)
  const more = count - shown.length
  const list = shown.map((name) => `  ${name}`).join("\n") + (more > 0 ? `\n  and ${more} more` : "")
  const current =
    question.current === null ? "" : `Now: ${question.current === "allowed" ? "allowed" : "not allowed"}.\n\n`
  const changed =
    question.previous === null
      ? ""
      : `The plugin list changed since your last answer, which was for: ${question.previous.length === 0 ? "none" : question.previous.join(", ")}.\n\n`
  return {
    message: `This project lists ${count} native plugin${count === 1 ? "" : "s"}. Allow ${count === 1 ? "it" : "them"} to run?`,
    detail:
      `${question.projectDir}\n\n${list}\n\n${changed}${current}` +
      "A native plugin is program code that runs inside the editor host with your account's full rights, outside the " +
      "script sandbox. The editor does not check the library files. Allow only if you trust where this project came " +
      "from and everyone who can change its folder.\n\n" +
      "Your answer is remembered for this project in this folder and this plugin list, in the editor's own settings. " +
      "It is asked again when the list changes, not when the library files do. You can change it in Project Settings, " +
      "under Native plugins."
  }
}

/**
 * Decides, for a local project, whether a host is started with --allow-plugins. The invariant that matters: `flag` is
 * true only when the project lists plugins AND the record holds "allowed" for its id in its folder.
 */
export class PluginTrust {
  private readonly read: (projectDir: string) => ProjectPlugins
  /**
   * The question on screen, by the folder's real path (trustKey), so two spellings of one folder share it: a host
   * started meanwhile waits for its answer, and a review waits for it to be answered before it asks
   */
  private readonly asking = new Map<string, Promise<unknown>>()

  constructor(private readonly deps: PluginTrustDeps) {
    this.read = deps.read ?? readProjectPlugins
  }

  /**
   * What the record says now, never asking. An answer given for another list than the project's now is no answer
   * (`previous` is its list): the question is asked again.
   */
  private decided(projectDir: string): Decided {
    const project = this.read(projectDir)
    if (project.listError !== null) {
      return { project, previous: null, launch: { flag: false, state: { plugins: [], listError: project.listError, answer: null } } }
    }
    if (project.names.length === 0) return { project, previous: null, launch: NoPluginLaunch }
    const recorded = project.projectId === null ? null : this.deps.store.answerFor(projectDir, project.projectId)
    const answer = recorded !== null && sameList(recorded.plugins, project.names) ? recorded : null
    const previous = recorded !== null && answer === null ? recorded.plugins : null
    return {
      project,
      previous,
      launch: {
        flag: answer?.allowed === true,
        state: {
          plugins: project.names,
          answer: answer === null ? null : answer.allowed ? "allowed" : "declined",
          ...(previous !== null ? { listChanged: true } : {}),
        },
      },
    }
  }

  /**
   * Before a host is started (the edit host, a restart, a play host): the recorded answer, asking first when the
   * project lists plugins and has none yet. A question that fails or cannot be recorded passes no flag.
   */
  async forLaunch(projectDir: string): Promise<PluginLaunch> {
    const key = this.questionKey(projectDir)
    if (this.asking.has(key)) {
      await this.questionAnswered(key)
      return this.decided(projectDir).launch
    }
    const { project, previous, launch } = this.decided(projectDir)
    if (launch.state === null || launch.state.answer !== null || project.names.length === 0 || project.projectId === null) {
      return launch
    }
    const { projectId, names } = project
    await this.onScreen(key, () => this.askAndRecord(projectDir, projectId, names, false, null, previous))
    // Read again: what the record says for the project as it is now (an id or a list that changed meanwhile has no answer)
    return this.decided(projectDir).launch
  }

  /**
   * Before the editor builds, or builds and runs, the project (n2build): a project that lists plugins is built only
   * when the user allowed them for its current list, asking first when there is no answer for it, exactly as before a
   * host starts (building a plugin compiles and runs its code's build, packaging it ships it, and running the game loads
   * it). A project that lists none, or a list n2build will refuse anyway, is not asked about and gets no flag.
   */
  async forBuild(projectDir: string): Promise<BuildGate> {
    const launch = await this.forLaunch(projectDir)
    const state = launch.state
    if (state === null || state.listError !== undefined || launch.flag) return { allowPlugins: launch.flag }
    const names = state.plugins.join(", ")
    if (state.answer === "declined") {
      return {
        refused:
          `Not built: this project lists native plugins (${names}) and you didn't allow them. Building packages their ` +
          "code and Build and Run runs it, so the editor builds a project with plugins only when they are allowed. " +
          "Change the answer in Project Settings > Native plugins (Plugin permission...) to build it.",
      }
    }
    return {
      refused:
        `Not built: this project lists native plugins (${names}) and there is no answer allowing them (the question ` +
        "was closed without one, or the answer couldn't be saved). Build again to be asked, or answer in Project " +
        "Settings > Native plugins.",
    }
  }

  /**
   * The user asked to see or change the answer: always asks. The new decision, or null when nothing changed (cancelled,
   * nothing to ask about, or the answer could not be recorded).
   */
  async review(projectDir: string): Promise<PluginLaunch | null> {
    const key = this.questionKey(projectDir)
    // A question already on screen for this folder is answered first; the review then shows what it recorded
    await this.questionAnswered(key)
    const { project, previous, launch } = this.decided(projectDir)
    if (project.names.length === 0 || project.projectId === null) return null
    const { projectId, names } = project
    const current = launch.state?.answer ?? null
    if (!(await this.onScreen(key, () => this.askAndRecord(projectDir, projectId, names, true, current, previous)))) {
      return null
    }
    return this.decided(projectDir).launch
  }

  /** The key of a folder's question: its real path, or the resolved path of one that can't be resolved */
  private questionKey(projectDir: string): string {
    return trustKey(projectDir, this.deps.platform ?? process.platform) ?? path.resolve(projectDir)
  }

  /** Waits until no question is on screen for the key (another may follow the one waited for) */
  private async questionAnswered(key: string): Promise<void> {
    for (let pending = this.asking.get(key); pending; pending = this.asking.get(key)) {
      await pending.catch(() => undefined)
    }
  }

  /** Runs a question as the one on screen for the key. The caller checked that none is. */
  private async onScreen<T>(key: string, ask: () => Promise<T>): Promise<T> {
    const question = ask()
    this.asking.set(key, question)
    try {
      return await question
    } finally {
      if (this.asking.get(key) === question) this.asking.delete(key)
    }
  }

  /** True when an answer was given and recorded */
  private async askAndRecord(
    projectDir: string,
    projectId: string,
    plugins: string[],
    review: boolean,
    current: PluginQuestion["current"],
    previous: string[] | null
  ): Promise<boolean> {
    let answer: boolean | null
    try {
      answer = await this.deps.ask({ projectDir, plugins, review, current, previous })
    } catch (e) {
      this.deps.log?.(`The native plugin question failed: ${e instanceof Error ? e.message : String(e)}`)
      return false
    }
    if (typeof answer !== "boolean") return false
    try {
      this.deps.store.record(projectDir, projectId, answer, plugins)
    } catch (e) {
      this.deps.log?.(`Couldn't record the answer about native plugins: ${e instanceof Error ? e.message : String(e)}`)
      return false
    }
    return true
  }
}
