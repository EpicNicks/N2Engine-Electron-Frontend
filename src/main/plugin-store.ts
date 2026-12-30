// Adding, updating and removing the open project's native plugins from the editor (engine #614): n2build plugins add, remove
// and list, which copy files and edit build.plugins, and build and run nothing.
//
// The rules it keeps:
//  - for a remote project the host's own n2build does it, by a plugin's name and version (remote-plugin-store.ts), and only
//    when the host was started for it;
//  - nothing is added or removed before the user said so in a dialog of the main process. For adding it shows the address and
//    the exact commit, which come from a dry run, and that commit is then the only one n2build may add (--expect-commit);
//  - the page gives texts only, each one argument of a program that is started without a shell; n2build checks them;
//  - never beside a build: both read and write the plugins' folders.
import type { IpcMain } from "electron"
import type { AvailablePlugin, HostState, N2BuildLocation, PluginAddRequest, PluginChange, ProjectPlugin } from "../shared/api"
import { Channels } from "../shared/api"
import type { EditorPage } from "./ipc"
import { handleResult } from "./ipc"
import { type RemotePluginClient, afterOnHost, runOnHost } from "./remote-plugin-store"

export const RemotePluginStoreReason = "This host is older than protocol 1.53.0, so the editor can't change its plugins: whoever runs it adds them there (n2build plugins add)"
export const RemoteByNameReason = "A plugin of a remote project is given by its name in the plugin list: its host takes no address from an editor"
export const OldN2BuildReason = "This engine's n2build can't show what it would add before it adds it: use a newer engine, or n2build plugins add yourself"
export const PluginStoreBusyReason = "The project's native plugins are being changed: wait until that has ended"

/** The longest text the page may send: an address is shown whole */
const MaxText = 300

/**
 * Text that someone else wrote, for a dialog: one line, without characters that hide or reorder what is there, or a run of
 * spaces that would wrap into a line of its own
 */
export function shown(text: string, most = 80): string {
  const plain = text.replace(/[\p{Cc}\p{Cf}\p{Z}]+/gu, " ").trim()
  return plain.length > most ? `${plain.slice(0, most)}...` : plain
}

const str = (v: unknown): v is string => typeof v === "string"
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)

/** A request from the page, checked: texts of one line, and a source that is no option of n2build's */
export function checkAddRequest(raw: unknown): PluginAddRequest {
  if (!isObject(raw)) throw new Error("A request to add a plugin must be an object")
  const text = (key: string): string | undefined => {
    const value = raw[key]
    if (value === undefined || value === "") return undefined
    if (!str(value) || value.length > MaxText || /\p{Cc}/u.test(value)) throw new Error(`The plugin's ${key} must be one line of text`)
    return value.trim() === "" ? undefined : value.trim()
  }
  const source = text("source")
  if (source === undefined || source.startsWith("-")) throw new Error("Name a plugin or a git address")
  const [version, folder, name] = [text("version"), text("folder"), text("name")]
  return { source, ...(version === undefined ? {} : { version }), ...(folder === undefined ? {} : { folder }), ...(name === undefined ? {} : { name }) }
}

/** n2build's arguments for adding; seen: what the user was shown, without it nothing is added */
export function addArguments(request: PluginAddRequest, projectDir: string, seen: { commit: string; folder?: string } | null): string[] {
  const args = ["plugins", "add", request.source, "--project", projectDir, "--json"]
  for (const key of ["folder", "name"] as const) if (request[key] !== undefined) args.push(`--${key}=${request[key]}`)
  // A plugin given by its address without a version is the newest commit: the one that was shown, should there be a newer one now
  const version = request.version ?? (seen !== null && isAddress(request.source) ? seen.commit : undefined)
  if (version !== undefined) args.push(`--version=${version}`)
  args.push(...(seen === null ? ["--dry-run"] : ["--expect-commit", seen.commit, `--expect-folder=${seen.folder ?? ""}`]))
  return args
}

/** As n2build tells a name from an address: a name has only these characters */
const isAddress = (source: string): boolean => !/^[A-Za-z0-9_-]+$/.test(source)

/** What a dry run said it would add */
export interface PluginPreview {
  name: string
  version: string
  commit: string
  source: string
  folder?: string
  licence?: string
  updatedFrom?: string
  /** What it takes the place of, when that came from elsewhere */
  replaces?: { source: string; folder?: string; version: string }
  unchanged: boolean
  settings: { key: string; description: string; optional: boolean }[]
  /** Android libraries it brings */
  libraries: string[]
}

/** A dry run's result, or an Error: anything else means that nobody knows what would be added */
export function parsePreview(result: Record<string, unknown>): PluginPreview {
  const { name, version, commit, source, folder, licence, updatedFrom, replaces, settings, libraries } = result
  if (result.dryRun !== true || !str(name) || !str(version) || !str(source) || !str(commit) || !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(commit)) {
    throw new Error("n2build did not say what it would add")
  }
  if (source.length > MaxText || (str(folder) && folder.length > MaxText)) throw new Error("The plugin's address is too long to be shown")
  return {
    name, version, commit, source, unchanged: result.unchanged === true,
    ...(str(folder) ? { folder } : {}), ...(str(licence) ? { licence } : {}), ...(str(updatedFrom) ? { updatedFrom } : {}),
    ...(isObject(replaces) && str(replaces.source) && str(replaces.version) ? { replaces: { source: replaces.source, version: replaces.version, ...(str(replaces.folder) ? { folder: replaces.folder } : {}) } } : {}),
    settings: Object.entries(isObject(settings) ? settings : {}).map(([key, value]) => {
      const { description, optional } = isObject(value) ? value : {}
      return { key, description: str(description) ? description : "", optional: optional === true }
    }),
    libraries: Array.isArray(libraries) ? libraries.filter(str) : [],
  }
}

/** A question of this file, for dialog.showMessageBox; index 0 is the only answer that does something */
export interface PluginStoreQuestion {
  message: string
  detail: string
  button: string
}

/** host: the project is on that remote host, else on this computer */
export function addQuestion(plugin: PluginPreview, host?: string): PluginStoreQuestion {
  const name = shown(plugin.name)
  const list = (lines: string[], most = 12): string => lines.slice(0, most).map((line) => `  ${shown(line, 200)}`).join("\n") + (lines.length > most ? `\n  and ${lines.length - most} more` : "")
  const settings = plugin.settings.map(({ key, description, optional }) => `${key}${optional ? " (optional)" : ""}${description === "" ? "" : `: ${description}`}`)
  // A host names only an https:// address without a user
  const address = (source: string): string => (host === undefined || source.startsWith("https://") ? shown(source, MaxText) : "a repository whose address the host does not show")
  const from = ({ source, folder }: { source: string; folder?: string }): string => `${address(source)}${folder === undefined ? "" : `, folder ${shown(folder, MaxText)}`}`
  const { replaces } = plugin
  return {
    message: replaces !== undefined ? `Replace the native plugin "${name}" with one from another place?` : plugin.updatedFrom === undefined ? `Add the native plugin "${name}" to this project?` : `Update the native plugin "${name}" from ${shown(plugin.updatedFrom)} to ${shown(plugin.version)}?`,
    detail:
      (host === undefined ? "" : `On the remote host: ${shown(host, 200)}\n`) +
      `From: ${from(plugin)}\n` +
      (replaces === undefined ? "" : `In place of: version ${shown(replaces.version)} from ${from(replaces)}\n`) +
      `${plugin.version === plugin.commit ? "" : `Version: ${shown(plugin.version)}\n`}Commit: ${plugin.commit}\nLicence: ${plugin.licence === undefined ? "none named" : shown(plugin.licence)}\n\n` +
      "This is native code. Once you build it, or a host or a game loads it, it has full access to " +
      `${host === undefined ? "this computer with your account's rights" : "that machine with the rights of the host's account"}. ` +
      "Adding only copies its files into plugins/ and lists it in the project; nothing is built or run by that. " +
      "Read it before you build it, and add it only if you trust where it comes from." +
      (settings.length === 0 ? "" : `\n\nIt asks for these settings (build.pluginSettings.${name} in project.n2proj):\n${list(settings)}`) +
      (plugin.libraries.length === 0 ? "" : `\n\nIt brings these Android libraries:\n${list(plugin.libraries)}`),
    button: replaces !== undefined ? "Replace" : plugin.updatedFrom === undefined ? "Add" : "Update",
  }
}

export function removeQuestion(name: string, changed: string | null, host?: string): PluginStoreQuestion {
  return {
    message: changed === null ? `Remove the native plugin "${shown(name)}" from this project?` : `Delete the changed files of "${shown(name)}" too?`,
    detail: changed === null ? `Deletes the folder plugins/${shown(name)} and takes the plugin off the project's list${host === undefined ? "" : `, on the remote host ${shown(host, 200)}`}.` : `${shown(changed, 600)}\n\nThey can't be brought back.`,
    button: changed === null ? "Remove" : "Delete",
  }
}

export function parseInstalled(result: Record<string, unknown>): ProjectPlugin[] {
  const states: readonly unknown[] = ["as-added", "changed", "missing", "interrupted", "by-hand"]
  return (Array.isArray(result.plugins) ? result.plugins : []).filter(isObject).flatMap(({ name, state, listed, version, source }) =>
    str(name) && states.includes(state)
      ? [{ name, state: state as ProjectPlugin["state"], listed: listed === true, ...(str(version) ? { version } : {}), ...(str(source) ? { source } : {}) }]
      : [])
}

export function parseAvailable(result: Record<string, unknown>): AvailablePlugin[] {
  return (Array.isArray(result.plugins) ? result.plugins : []).filter(isObject).flatMap(({ name, latest, licence, description, platforms }) =>
    str(name) && str(latest)
      ? [{ name, latest, ...(str(licence) ? { licence } : {}), ...(str(description) ? { description } : {}), ...(Array.isArray(platforms) ? { platforms: platforms.filter(str) } : {}) }]
      : [])
}

export interface PluginStoreIpcDeps {
  page: EditorPage
  hostState: () => HostState
  locate: () => N2BuildLocation
  /** N2BuildRunner's: a short command's result, and whether it knows an option */
  runner: {
    answer(script: string, args: string[], signal?: AbortSignal): Promise<Record<string, unknown>>
    knows(script: string, option: string): Promise<boolean>
  }
  /** The connected remote host, null when it has no pluginStore capability */
  remote: () => { client: RemotePluginClient; name: string } | null
  /** Whether Build Settings or the plugins' own build is running */
  building: () => boolean
  /** A dialog the page can't answer: true for its button */
  ask: (question: PluginStoreQuestion) => Promise<boolean>
}

/** @returns whether a change is under way, for the builds, which must not start then; and the end of what only looks, for the editor's */
export function registerPluginStoreIpc(ipcMain: IpcMain, deps: PluginStoreIpcDeps): { changing: () => boolean; shutdown: () => void } {
  const { page, hostState, locate, runner, building, ask, remote } = deps
  const handle = (channel: string, handler: (...args: unknown[]) => unknown): void => handleResult(ipcMain, channel, page, handler)
  let looking: AbortController | null = null
  let changing = false

  /** The remote host the project is on, or null for a local project */
  const remoteHost = (): { client: RemotePluginClient; name: string } | null => {
    if (hostState().mode !== "remote") return null
    const host = remote()
    if (host === null) throw new Error(RemotePluginStoreReason)
    return host
  }
  const projectDir = (): string => {
    const host = hostState()
    if (!host.projectPath) throw new Error("Open a project first")
    return host.projectPath
  }
  const script = (): string => {
    const location = locate()
    if (location.path === null || location.problem !== null) throw new Error(location.problem ?? "n2build was not found")
    return location.path
  }
  const run = async (args: string[], signal?: AbortSignal): Promise<Record<string, unknown>> => {
    const result = await runner.answer(script(), args, signal)
    if (result.ok !== true) throw new Error(str(result.error) ? result.error : "n2build failed")
    return result
  }
  /** One change at a time, and none beside a build */
  const change = async <T>(work: (dir: string, still: () => void) => Promise<T>, where = projectDir): Promise<T> => {
    const dir = where()
    if (changing) throw new Error(PluginStoreBusyReason)
    if (building()) throw new Error("A build is running: change the plugins when it has ended")
    changing = true
    try {
      // While a question is open the project can be closed and another one opened
      return await work(dir, () => {
        if (where() !== dir) throw new Error("Nothing was changed: another project is open now")
      })
    } finally {
      changing = false
    }
  }

  /** Whether it is still the same connection: a question can stay open while the editor connects elsewhere */
  const connection = (): string => {
    const host = remoteHost()
    return host === null ? "" : JSON.stringify([host.name, hostState().launch])
  }
  /** For a run on the host: whether it is still the connection it was begun on */
  const lostSince = (at: string): (() => boolean) => () => {
    try {
      return connection() !== at
    } catch {
      return true
    }
  }
  const readOnHost = async (client: RemotePluginClient, action: string): Promise<Record<string, unknown>> => (await runOnHost(client, action, {}, { lost: lostSince(connection()) })).result
  const addOnHost = (host: { client: RemotePluginClient; name: string }, request: PluginAddRequest): Promise<PluginChange | null> => {
    if (isAddress(request.source) || request.folder !== undefined || request.name !== undefined) throw new Error(RemoteByNameReason)
    return change(async (at, still) => {
      const lost = lostSince(at)
      const look = (looking = new AbortController())
      let plugin: PluginPreview
      try {
        plugin = parsePreview((await runOnHost(host.client, "preview", { name: request.source, version: request.version }, { signal: look.signal, still, lost })).result)
      } catch (e) {
        if (look.signal.aborted) return null
        throw e
      } finally {
        looking = null
      }
      if (look.signal.aborted) return null
      if (plugin.unchanged) return { name: plugin.name, version: plugin.version, changed: false }
      if (!(await ask(addQuestion(plugin, host.name)))) return null
      // The host takes the commit of that preview, or refuses. This can be stopped too: the host knows what it left half done
      const adding = (looking = new AbortController())
      try {
        const { info } = await runOnHost(host.client, "add", { name: plugin.name, version: plugin.version }, { signal: adding.signal, still, lost })
        return { name: plugin.name, version: plugin.version, changed: true, onHost: afterOnHost(info, true) }
      } catch (e) {
        if (e instanceof Error && e.name === "AbortError") throw new Error(`Stopped. If ${plugin.name} is listed as cut off, add it again or remove it`)
        throw e
      } finally {
        looking = null
      }
    }, connection)
  }

  handle(Channels.pluginStoreList, async (): Promise<ProjectPlugin[]> => {
    const host = remoteHost()
    return parseInstalled(host === null ? await run(["plugins", "list", "--project", projectDir(), "--json"]) : await readOnHost(host.client, "installed"))
  })
  handle(Channels.pluginStoreAvailable, async (): Promise<AvailablePlugin[]> => {
    const host = remoteHost()
    return parseAvailable(host === null ? await run(["plugins", "list", "--available", "--project", projectDir(), "--json"]) : await readOnHost(host.client, "available"))
  })

  handle(Channels.pluginStoreAdd, (raw): Promise<PluginChange | null> => {
    const request = checkAddRequest(raw)
    const host = remoteHost()
    if (host !== null) return addOnHost(host, request)
    return change(async (dir, still) => {
      const look = (looking = new AbortController())
      let plugin: PluginPreview
      try {
        // An older n2build takes --dry-run and adds the plugin all the same
        if (!(await runner.knows(script(), "--expect-folder"))) throw new Error(OldN2BuildReason)
        if (look.signal.aborted) return null
        plugin = parsePreview(await run(addArguments(request, dir, null), look.signal))
      } catch (e) {
        if (look.signal.aborted) return null
        throw e
      } finally {
        looking = null
      }
      if (look.signal.aborted) return null
      if (plugin.unchanged) return { name: plugin.name, version: plugin.version, changed: false }
      if (!(await ask(addQuestion(plugin)))) return null
      still()
      await run(addArguments(request, dir, plugin))
      return { name: plugin.name, version: plugin.version, changed: true }
    })
  })
  // On this computer only the look at what would be added is stopped: ending n2build while it copies would leave half a plugin
  handle(Channels.pluginStoreCancel, (): void => looking?.abort())

  handle(Channels.pluginStoreRemove, (name): Promise<PluginChange | null> => {
    if (!str(name) || !/^[A-Za-z0-9_-]{1,64}$/.test(name) || name.startsWith("-")) throw new Error("Name a plugin of the project")
    const host = remoteHost()
    if (host !== null) {
      return change(async (at, still) => {
        if (!(await ask(removeQuestion(name, null, host.name)))) return null
        const { info } = await runOnHost(host.client, "remove", { name }, { still, lost: lostSince(at) })
        return { name, changed: true, onHost: afterOnHost(info, false) }
      }, connection)
    }
    return change(async (dir, still) => {
      if (!(await ask(removeQuestion(name, null)))) return null
      still()
      const args = ["plugins", "remove", name, "--project", dir, "--json"]
      const result = await runner.answer(script(), args)
      if (result.ok !== true) {
        const error = str(result.error) ? result.error : "n2build failed"
        // n2build deletes nothing that someone changed or added unless it is told to
        if (!error.includes("--force")) throw new Error(error)
        if (!(await ask(removeQuestion(name, error.replace(/: move them away.*$/s, ""))))) return null
        still()
        await run([...args, "--force"])
      }
      return { name, changed: true }
    })
  })
  return { changing: () => changing, shutdown: () => looking?.abort() }
}
