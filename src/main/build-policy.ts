// Who may build on a remote host, as the owner decides it (frontend issue #100). The owner is the person at this editor:
// the host has no owner identity, so the agent endpoint (agent-endpoint.ts) asks here before it lets an AI agent start a
// build, and the answer is the editor's own. Another client that holds an admin token and talks to the host directly does
// not pass through this editor and is not asked; the host's own gate (--allow-builds) and Admin role are what bind it.
//
// Two settings:
//  - adminsMayBuild (kept in the editor's user data): an agent's build request runs without the question each time;
//  - revoked (this editor session only): the owner answered "stop agent builds" in the question. Agent builds are then
//    refused without asking, until the owner restores them in Build Settings, or the editor's connection to the host ends.
import * as fs from "node:fs"
import * as path from "node:path"
import type { BuildPolicyState } from "../shared/api"

export const InitialBuildPolicy: BuildPolicyState = { adminsMayBuild: false, revoked: false }

/** What the endpoint does with an agent's request to start (or cancel) a build */
export type BuildDecision = "refuse" | "allow" | "ask"

/** The owner's answer to the question before a build */
export type BuildAnswer = "allow" | "deny" | "revoke"

export class BuildPolicy {
  private adminsMayBuild = false
  private revoked = false
  private readonly listeners: Array<(state: BuildPolicyState) => void> = []

  /** file: where adminsMayBuild is kept (null: not kept) */
  constructor(
    private readonly file: string | null = null,
    private readonly log: (message: string) => void = () => {}
  ) {
    if (file !== null) this.load(file)
  }

  get state(): BuildPolicyState {
    return { adminsMayBuild: this.adminsMayBuild, revoked: this.revoked }
  }

  onChange(listener: (state: BuildPolicyState) => void): void {
    this.listeners.push(listener)
  }

  /** Revoked wins over the setting: refused outright; else allowed without the question, or asked */
  decide(): BuildDecision {
    if (this.revoked) return "refuse"
    return this.adminsMayBuild ? "allow" : "ask"
  }

  /** The page's change: only the fields given. Turning "may build" on is the owner restoring what was revoked. */
  apply(patch: { adminsMayBuild?: boolean; revoked?: boolean }): BuildPolicyState {
    if (patch.adminsMayBuild !== undefined && typeof patch.adminsMayBuild !== "boolean") throw new Error("adminsMayBuild must be a boolean")
    if (patch.revoked !== undefined && patch.revoked !== false) throw new Error("the page can only restore agent builds, not revoke them")
    const before = this.state
    if (patch.adminsMayBuild !== undefined) this.adminsMayBuild = patch.adminsMayBuild
    if (patch.revoked === false || patch.adminsMayBuild === true) this.revoked = false
    if (this.adminsMayBuild !== before.adminsMayBuild) this.save()
    this.emit(before)
    return this.state
  }

  /** The owner's "stop agent builds" answer */
  revoke(): void {
    const before = this.state
    this.revoked = true
    this.emit(before)
  }

  /** The editor's connection to the host ended: what was revoked for the session is over */
  endSession(): void {
    const before = this.state
    this.revoked = false
    this.emit(before)
  }

  private emit(before: BuildPolicyState): void {
    const now = this.state
    if (now.adminsMayBuild === before.adminsMayBuild && now.revoked === before.revoked) return
    for (const l of this.listeners) l(now)
  }

  private load(file: string): void {
    try {
      const value = JSON.parse(fs.readFileSync(file, "utf8")) as { adminsMayBuild?: unknown }
      this.adminsMayBuild = value.adminsMayBuild === true
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") this.log(`the build policy could not be read, so agent builds are asked about: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  private save(): void {
    if (this.file === null) return
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true })
      fs.writeFileSync(this.file, JSON.stringify({ version: 1, adminsMayBuild: this.adminsMayBuild }, null, 2), { mode: 0o600 })
    } catch (e) {
      this.log(`the build policy could not be saved: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
}
