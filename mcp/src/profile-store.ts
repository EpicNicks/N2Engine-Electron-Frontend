// The captures of n2_profile_capture, in a private temp folder of the bridge's own: no tool takes or answers a path, a
// capture is named by an id. The oldest go when there are more than MaxProfiles, and all of them with the bridge.
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { readCapture, type ProfileCapture } from "../../src/protocol/profile"
import { MaxProfiles } from "./limits"

export class ProfileStore {
  private dir: string | null = null
  private count = 0
  /** Ids, oldest first */
  private ids: string[] = []
  /** The one read last: a report is usually followed by another of the same capture */
  private open: { id: string; capture: ProfileCapture } | null = null

  constructor(private readonly tempRoot: string = os.tmpdir()) {}

  /** Checks that it is a capture, keeps it, and answers its id and what is in it */
  save(bytes: Uint8Array): { id: string; capture: ProfileCapture } {
    const capture = readCapture(bytes)
    if (this.dir === null) {
      this.dir = fs.mkdtempSync(path.join(this.tempRoot, "n2-mcp-profiles-"))
      try {
        fs.chmodSync(this.dir, 0o700)
      } catch {
        // Windows has no such modes
      }
    }
    const id = `p${++this.count}`
    fs.writeFileSync(this.file(id), bytes, { mode: 0o600 })
    this.ids.push(id)
    while (this.ids.length > MaxProfiles) fs.rmSync(this.file(this.ids.shift()!), { force: true })
    this.open = { id, capture }
    return this.open
  }

  get newest(): string | undefined {
    return this.ids[this.ids.length - 1]
  }

  get kept(): readonly string[] {
    return this.ids
  }

  /** undefined: no such capture, or no longer. Only an id the store gave reaches the file system. */
  load(id: string): ProfileCapture | undefined {
    if (!this.ids.includes(id)) return undefined
    if (this.open?.id !== id) this.open = { id, capture: readCapture(fs.readFileSync(this.file(id))) }
    return this.open.capture
  }

  dispose(): void {
    if (this.dir !== null) {
      try {
        fs.rmSync(this.dir, { recursive: true, force: true })
      } catch {
        // best effort
      }
    }
    this.dir = null
    this.ids = []
    this.open = null
  }

  private file(id: string): string {
    return path.join(this.dir!, `${id}.n2prof`)
  }
}
