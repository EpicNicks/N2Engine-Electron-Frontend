// "Reach the game" (frontend #106): how the editor reaches a web game the remote host serves, chosen in Build settings
// and remembered for each remote. Separate connection (GameForward, a second ssh forward; recommended) or Through the
// editor (EditorForward, over the editor's own connection; protocol 1.43.0). The choice is kept in a JSON file in the
// app's user data folder, by the remote's name; a remote with no choice gets defaultGameReach. Node only: unit tested.
import * as fs from "fs"
import * as path from "path"
import { type GameReach, isGameReach } from "../protocol/remote-build"
import type { GameForwardState } from "../shared/api"

/** At most this many remotes are remembered (the newest choices are kept) */
export const MaxRememberedReaches = 50

export class GameReachStore {
  constructor(private readonly file: string) {}

  /** The choice for this remote, or null; a missing, unreadable or malformed file remembers nothing */
  get(remote: string): GameReach | null {
    return this.read().get(remote) ?? null
  }

  /** Remembers the choice for this remote (it becomes the newest) */
  set(remote: string, reach: GameReach): void {
    if (!isGameReach(reach)) throw new Error("Reach the game is Separate connection or Through the editor")
    const entries = this.read()
    entries.delete(remote)
    const kept = [[remote, reach] as const, ...entries].slice(0, MaxRememberedReaches)
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true })
      fs.writeFileSync(this.file, JSON.stringify(Object.fromEntries(kept)))
    } catch (err) {
      console.error("Error saving how games are reached:", err)
    }
  }

  private read(): Map<string, GameReach> {
    let parsed: unknown
    try {
      parsed = JSON.parse(fs.readFileSync(this.file, "utf-8"))
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") console.error("Error reading how games are reached:", err)
      return new Map()
    }
    const entries = new Map<string, GameReach>()
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return entries
    for (const [remote, reach] of Object.entries(parsed)) {
      if (isGameReach(reach)) entries.set(remote, reach)
    }
    return entries
  }
}

/** The name a remote's choice is kept under: how it is connected, and its name (user@host:port, or host:port) */
export function reachKey(host: { mode: string; direct?: boolean; projectPath: string | null }): string | null {
  if (host.mode !== "remote" || host.projectPath === null || host.projectPath === "") return null
  return `${host.direct === true ? "direct" : "ssh"}:${host.projectPath}`
}

/** What a way of reaching the game offers (GameForward and EditorForward both do) */
export interface ReachForward {
  readonly state: GameForwardState
  follow(port: number | null): void
  reconnect(): GameForwardState
  address(): string
  stop(): void
}

/**
 * Follows the host's served port with the chosen way, and only that one: the other is stopped. A change of the choice
 * while the game is served moves it to the new way at once.
 */
export class ReachingForward {
  private port: number | null = null
  private using: GameReach | null = null

  constructor(private readonly ways: Record<GameReach, ReachForward>, private readonly reach: () => GameReach) {}

  private current(): ReachForward {
    return this.ways[this.using ?? this.reach()]
  }

  get state(): GameForwardState {
    return this.current().state
  }

  /** The way in use now (the one chosen when the game was last followed), or the current choice */
  get reachInUse(): GameReach {
    return this.using ?? this.reach()
  }

  follow(port: number | null): void {
    const chosen = this.reach()
    if (port === this.port && chosen === this.using) return
    this.port = port
    if (port === null) {
      this.stop()
      return
    }
    // The other way first, so the page's last word is the chosen way's
    for (const [reach, way] of Object.entries(this.ways)) if (reach !== chosen) way.stop()
    this.using = chosen
    this.ways[chosen].follow(port)
  }

  /** The choice changed: a served game moves to it */
  reachChanged(): void {
    if (this.port === null) return
    const port = this.port
    this.port = null
    this.follow(port)
  }

  reconnect(): GameForwardState {
    return this.current().reconnect()
  }

  address(): string {
    return this.current().address()
  }

  stop(): void {
    this.port = null
    this.using = null
    for (const way of Object.values(this.ways)) way.stop()
  }
}
