// Building the open project's native plugins from the editor, without a DOM: the build's state, what the compilers said
// with file and line, and the restart of the editor's host that loads the new version. .NET can't be unloaded, and no
// native library of a running host can be replaced safely, so a new version needs a new host; the store brings the open
// scene and its unsaved changes back (EditorStore.restartHost). The main process runs n2build and asks for the
// permission native plugins need (main/plugin-build.ts). Given its pieces (or fakes), so it is unit tested in Node.
import { batch, computed, signal, type ReadonlySignal } from "@preact/signals-core"
import type { BuildDiagnostic, BuildEvent, BuildState, BuildUpdate, HostMode, PluginBuildApi, PluginTrustState } from "../shared/api"
import type { LogLevel } from "./console-store"

/** At most this many messages and log lines are kept: the first messages (later ones often follow from them), the last lines */
export const MaxDiagnostics = 500
export const MaxPluginLogLines = 1000

export const RemotePluginsNote =
  "The plugins of a remote project are built on its host, by whoever runs it: n2build plugins there, then a new start of the host. The editor does neither."

/** "plugins/ship/src/Dice.cs(10,5)", or "" when the message names no file */
export function placeOf({ file, line, column }: Pick<BuildDiagnostic, "file" | "line" | "column">): string {
  if (file === undefined) return ""
  if (line === undefined) return file
  return `${file}(${line}${column === undefined ? "" : `,${column}`})`
}

/** A message in one line, as compilers print it */
export function diagnosticLine(found: BuildDiagnostic): string {
  const place = placeOf(found)
  return `${place === "" ? `${found.plugin}: ` : `${place}: `}${found.severity}${found.code === undefined ? "" : ` ${found.code}`}: ${found.message}`
}

const count = (n: number, what: string): string => `${n} ${what}${n === 1 ? "" : "s"}`

export interface PluginBuildDeps {
  api: PluginBuildApi
  mode: ReadonlySignal<HostMode>
  projectPath: ReadonlySignal<string | null>
  /** The plugins the open project lists (null: none, or not a local project) */
  trust: ReadonlySignal<PluginTrustState | null>
  /** The editor is doing something that a restart must not cut into (EditorStore.busy) */
  busy: ReadonlySignal<string | null>
  /** A game starts or runs: a restart of the editor's host would end it */
  playing: ReadonlySignal<string | null>
  /** Restarts the host with the open scene and its unsaved changes; resolves whether it runs again */
  restartHost: () => Promise<boolean>
  /** Shows the compilers' messages (Project Settings > Native plugins): a build that a shortcut started failed */
  showMessages: () => void
  /** A line in the console */
  note: (level: LogLevel, message: string) => void
  onError: (what: string, error: unknown) => void
}

export class PluginBuildModel {
  readonly state
  /** What the compilers said in the last build, errors first */
  readonly diagnostics
  readonly log = signal<readonly string[]>([])
  /** Built, and not loaded by the editor's host yet */
  readonly pendingRestart = signal(false)
  /** From the click until the new host runs: the build, and the restart after it */
  readonly working = signal(false)
  /** Why the plugins can't be built now, or null */
  readonly unavailable
  readonly summary
  private readonly found = signal<readonly BuildDiagnostic[]>([])
  /** The build whose end buildAndReload waits for */
  private waiting: { id: number; ended: (state: BuildState) => void } | null = null

  constructor(private readonly deps: PluginBuildDeps) {
    this.state = signal<BuildState>(deps.api.state())
    this.diagnostics = computed(() => [
      ...this.found.value.filter((d) => d.severity === "error"),
      ...this.found.value.filter((d) => d.severity === "warning"),
    ])
    this.unavailable = computed<string | null>(() => {
      if (deps.mode.value === "remote") return RemotePluginsNote
      const trust = deps.trust.value
      if (deps.projectPath.value === null || trust === null) return "This project lists no native plugins (build.plugins in project.n2proj)."
      return trust.listError ?? null
    })
    this.summary = computed(() => this.describe())
    deps.api.onUpdate((update) => this.onUpdate(update))
  }

  private describe(): string {
    const { status, step, result, message } = this.state.value
    const errors = this.found.value.filter((d) => d.severity === "error").length
    const warnings = this.found.value.length - errors
    const counted = [...(errors > 0 ? [count(errors, "error")] : []), ...(warnings > 0 ? [count(warnings, "warning")] : [])].join(", ")
    switch (status) {
      case "running":
        return `${step?.title ?? "Building the native plugins"}...`
      case "succeeded":
        return (
          `Built${counted === "" ? "" : ` (${counted})`}. ` +
          (this.working.value
            ? "Restarting the editor's host..."
            : this.pendingRestart.value
              ? "The editor's host still has the version from before: restart it to load the new one. A game started now has it already."
              : "The editor's host has the new version.")
        )
      case "failed":
        return errors > 0 ? `Not built: ${counted}. The version from before stays loaded.` : `Not built: ${result?.error ?? message ?? "unknown error"}`
      case "cancelled":
        return "Cancelled. The version from before stays loaded."
      default:
        return ""
    }
  }

  private onUpdate({ state, events }: BuildUpdate): void {
    batch(() => {
      if (state.id !== this.state.value.id) {
        this.found.value = []
        this.log.value = []
      }
      this.state.value = state
      this.take(events)
    })
    if (this.waiting && state.id === this.waiting.id && state.status !== "running") {
      const { ended } = this.waiting
      this.waiting = null
      ended(state)
    }
  }

  private take(events: readonly BuildEvent[]): void {
    const found: BuildDiagnostic[] = []
    const lines: string[] = []
    for (const event of events) {
      if (event.type === "diagnostic") {
        if (this.found.value.length + found.length < MaxDiagnostics) {
          found.push(event)
          this.deps.note(event.severity === "error" ? "error" : "warn", diagnosticLine(event))
        }
      } else if (event.type === "log") lines.push(event.text)
      else if (event.type === "warning") lines.push(`warning: ${event.text}`)
      else if (event.type === "step") lines.push(`== ${event.title}`)
    }
    if (found.length > 0) this.found.value = [...this.found.value, ...found]
    if (lines.length > 0) this.log.value = [...this.log.value, ...lines].slice(-MaxPluginLogLines)
  }

  /**
   * Builds the plugins and, when that worked, restarts the editor's host with the open scene and its unsaved changes. A
   * running game is left alone: the new version waits for a restart then. Resolves whether the new version is loaded.
   */
  async buildAndReload(): Promise<boolean> {
    if (this.working.value || this.state.value.status === "running") return false
    const { note } = this.deps
    const unavailable = this.unavailable.value
    if (unavailable !== null) {
      this.deps.onError("The native plugins weren't built", new Error(unavailable))
      return false
    }
    const project = this.deps.projectPath.value
    this.working.value = true
    note("info", "Building the native plugins")
    try {
      let ended: BuildState
      try {
        ended = await this.build()
      } catch (e) {
        // Refused (not allowed, another build): nothing ran
        this.deps.onError("The native plugins weren't built", e)
        return false
      }
      if (this.deps.projectPath.value !== project) return false
      if (ended.status !== "succeeded") {
        if (ended.status === "failed") {
          this.deps.showMessages()
          note("error", `The native plugins weren't built: ${ended.result?.error ?? ended.message ?? "unknown error"}`)
        }
        return false
      }
      this.pendingRestart.value = true
      if (this.deps.playing.value !== null || this.deps.busy.value !== null) {
        note("info", "The native plugins are built. Restart the host to load them in the editor.")
        return false
      }
      note("info", "The native plugins are built: restarting the editor's host to load them")
      return await this.reload()
    } finally {
      this.working.value = false
    }
  }

  /** Restarts the editor's host for the version that was built; resolves whether it runs again */
  async reload(): Promise<boolean> {
    const restarted = await this.deps.restartHost()
    if (restarted) this.pendingRestart.value = false
    return restarted
  }

  /** A host was started: it loaded what is in the project's folder */
  hostStarted(): void {
    this.pendingRestart.value = false
  }

  cancel(): void {
    void this.deps.api.cancel().catch((e) => this.deps.onError("Failed to cancel the build", e))
  }

  open(found: BuildDiagnostic): void {
    if (found.file === undefined) return
    const { file, line, column } = found
    void this.deps.api.openSource({ file, line, column }).catch((e) => this.deps.onError("Failed to open the file", e))
  }

  /** Starts a build and resolves with its state once it ended; rejects when it was refused */
  private async build(): Promise<BuildState> {
    const started = await this.deps.api.start()
    // A build can be over before start's answer is here
    const now = this.state.value
    if (now.id === started.id && now.status !== "running") return now
    if (started.status !== "running") return started
    return new Promise((ended) => {
      this.waiting = { id: started.id, ended }
    })
  }
}
