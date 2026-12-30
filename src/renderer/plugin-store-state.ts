// The native plugins of the open project as the editor adds, updates and removes them (engine #614), without a DOM. The main
// process runs n2build and asks the user (main/plugin-store.ts). After a change the editor's host is started again: it keeps
// project.n2proj in memory and would write the old plugin list back with the next project setting.
import { batch, signal, type ReadonlySignal } from "@preact/signals-core"
import { OfficialPluginRepository, type AvailablePlugin, type PluginAddRequest, type PluginChange, type PluginStoreApi, type ProjectPlugin } from "../shared/api"

export interface PluginStoreDeps {
  api: PluginStoreApi
  /** A game starts or runs: the restart after a change would end it */
  playing: ReadonlySignal<string | null>
  project: ReadonlySignal<string | null>
  /** The project is on a remote host, which holds its project.n2proj itself */
  remote: ReadonlySignal<boolean>
  restartHost: () => Promise<boolean>
  note: (level: "info" | "warn", message: string) => void
}

export class PluginStoreModel {
  readonly installed = signal<readonly ProjectPlugin[]>([])
  /** Whether `installed` was read for this project; an empty list means nothing before that */
  readonly known = signal(false)
  /** The official list; null: not asked for yet */
  readonly available = signal<readonly AvailablePlugin[] | null>(null)
  /** What is being done, or null */
  readonly working = signal<string | null>(null)
  /** The look at what would be added can be stopped */
  readonly looking = signal(false)
  readonly error = signal<string | null>(null)
  /** What the last change did */
  readonly said = signal("")

  private reads = 0

  constructor(private readonly deps: PluginStoreDeps) {
    // Here and not where it is shown: the section is built anew when the first plugin comes, and what was just done must stay
    deps.project.subscribe(() => this.forget())
  }

  private async run(what: string, work: () => Promise<void>): Promise<void> {
    if (this.working.value !== null) return
    batch(() => {
      this.working.value = what
      this.error.value = null
    })
    try {
      await work()
    } catch (e) {
      this.error.value = e instanceof Error ? e.message : String(e)
    } finally {
      batch(() => {
        this.working.value = null
        this.looking.value = false
      })
    }
  }

  /** What the last failed read said */
  private readError: string | null = null

  /** Another project: nothing of the one before stays */
  private forget(): void {
    this.reads++
    batch(() => {
      this.installed.value = []
      this.known.value = false
      this.available.value = null // a remote host has its own list
      this.error.value = null
      this.said.value = ""
    })
  }

  /** Reads the project's plugins; of two reads the later one counts (another project was opened meanwhile) */
  async refresh(): Promise<void> {
    const read = ++this.reads
    try {
      const installed = await this.deps.api.list()
      if (read !== this.reads) return
      batch(() => {
        this.installed.value = installed
        this.known.value = true
        // Only the error of an earlier read is settled by this one, not that of a change
        if (this.error.value === this.readError) this.error.value = null
        this.readError = null
      })
    } catch (e) {
      if (read === this.reads) this.error.value = this.readError = e instanceof Error ? e.message : String(e)
    }
  }

  browse(): Promise<void> {
    return this.run("Fetching the plugin list...", async () => {
      const project = this.deps.project.value
      const available = await this.deps.api.available()
      if (this.deps.project.value === project) this.available.value = available
    })
  }

  /** The newer version of a plugin from the list, once that was fetched. A remote host checks itself that it came from there */
  updateFor({ name, state, version, source }: ProjectPlugin): string | null {
    const offered = this.available.value?.find((plugin) => plugin.name === name)
    return offered !== undefined && state !== "interrupted" && version !== undefined && (this.deps.remote.value || source === OfficialPluginRepository) && offered.latest !== version ? offered.latest : null
  }

  private async changed(work: () => Promise<PluginChange | null>, what: (change: PluginChange) => string): Promise<boolean> {
    // A remote host is not started again by this, so its game can go on
    if (!this.deps.remote.value && this.deps.playing.value !== null) throw new Error("Stop the game first: the editor's host is started again after the change")
    const project = this.deps.project.value
    const change = await work().catch(async (e: unknown) => {
      // The host may have done it, or half of it
      if (this.deps.remote.value && this.deps.project.value === project) await this.refresh()
      throw e
    })
    this.looking.value = false
    if (change === null) return false
    this.said.value = what(change)
    if (!change.changed) return true
    this.deps.note("info", what(change))
    // Another project's host never read the old list
    if (this.deps.project.value !== project) return true
    await this.refresh()
    if (change.onHost !== undefined) {
      this.said.value = `${this.said.value} ${change.onHost}`.trim()
      return true
    }
    this.working.value = "Restarting the editor's host..."
    // A game that was started meanwhile is not ended
    if (this.deps.playing.value !== null || !(await this.deps.restartHost())) {
      const warning = "The editor's host still has the plugin list from before. Restart it before you change a project setting, which would write that list back."
      this.said.value = `${this.said.value} ${warning}`
      this.deps.note("warn", warning)
    }
    return true
  }

  /** Resolves whether the project has the plugin now */
  async add(request: PluginAddRequest): Promise<boolean> {
    let added = false
    await this.run(`Looking at ${request.source}...`, async () => {
      this.looking.value = true
      added = await this.changed(() => this.deps.api.add(request), ({ name, version, changed }) =>
        changed ? `Added ${name} ${version}. Nothing was built yet.` : `The project has ${name} ${version} already.`)
    })
    return added
  }

  cancel(): void {
    void this.deps.api.cancel().catch((e) => console.error("Failed to stop n2build:", e))
  }

  remove(name: string): Promise<void> {
    return this.run(`Removing ${name}...`, async () => {
      await this.changed(() => this.deps.api.remove(name), () => `Removed ${name}.`)
    })
  }
}
