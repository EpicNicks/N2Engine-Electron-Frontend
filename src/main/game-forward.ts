// Reaching a web game the remote host serves (protocol 1.42.0, frontend #105/#106 "Separate connection"): after Build
// and Run of the web target, the host runs n2build run and serves the package on ITS loopback, on a port the system
// picked there, and reports that port in BuildState.servePort. The editor reaches it with a second ssh, beside its own
// tunnel and with the same address, port and key:
//
//   ssh -N -L 127.0.0.1:<localPort>:127.0.0.1:<servePort> ... -- user@host
//
// One forward at a time, only to the port the host reported (never one from the page), opened when the host says it
// serves and killed when it stops: Stop, the build's end, a disconnect, a quit. A forward that is still opening when it
// is no longer wanted is killed too (no orphaned ssh). A forward that dies on its own is reported as lost, and stays so
// until Reconnect or until the host reports another port. Node only (no Electron): unit tested with a fake ssh.
import { describeExit } from "./host-launcher"
import { RemoteSettings, SshTunnel, TunnelOptions } from "./ssh-tunnel"
import type { GameForwardState } from "../shared/api"
import { InitialGameForwardState } from "../shared/api"

/** What the forward needs of an SshTunnel */
export type ForwardHandle = Pick<SshTunnel, "localPort" | "exit" | "lastOutput" | "onExit" | "kill">

export interface GameForwardDeps {
  /** The ssh settings the editor is connected through, or null (a direct address, or not connected) */
  remote: () => RemoteSettings | null
  /** Each change of the state (the main process sends it to the page) */
  publish: (state: GameForwardState) => void
  /** Opens the forward (default SshTunnel.open) */
  open?: (options: TunnelOptions) => Promise<ForwardHandle>
  /** Aborted when the editor quits: an ssh still opening is killed, or never spawned */
  signal?: AbortSignal
  log?: (message: string) => void
}

/** Why there is no forward when the editor is not connected through ssh */
export const NoSshReason =
  "The game is reached through a second ssh forward, and this editor is not connected to the host through ssh"

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e))

export class GameForward {
  private stateValue: GameForwardState = InitialGameForwardState
  /** The host's port being followed (null: no game served) */
  private port: number | null = null
  private handle: ForwardHandle | null = null
  /** Kills the ssh being opened, until open settles */
  private killOpening: (() => void) | null = null
  /** Bumped by every close: an open that settles for an older generation is not wanted any more */
  private generation = 0
  private readonly open: (options: TunnelOptions) => Promise<ForwardHandle>

  constructor(private readonly deps: GameForwardDeps) {
    this.open = deps.open ?? SshTunnel.open
  }

  get state(): GameForwardState {
    return this.stateValue
  }

  /** The host's port the forward follows, or null */
  get followedPort(): number | null {
    return this.port
  }

  private publish(state: GameForwardState): void {
    this.stateValue = state
    this.deps.publish(state)
  }

  /**
   * The port the host serves the game on now (null: it does not serve). A new port replaces the forward; the same port
   * changes nothing, so a lost forward stays lost until reconnect().
   */
  follow(port: number | null): void {
    if (port === this.port) return
    this.close()
    this.port = port
    if (port === null) {
      if (this.stateValue.status !== "idle") this.publish(InitialGameForwardState)
      return
    }
    this.connect(port)
  }

  /** Opens the forward again after it was lost (or could not be opened) while the host still serves */
  reconnect(): GameForwardState {
    if (this.port === null) throw new Error("No game is being served")
    if (this.stateValue.status === "open" || this.stateValue.status === "connecting") return this.stateValue
    this.close()
    this.connect(this.port)
    return this.stateValue
  }

  /** The forward's address while it is open, else an Error saying why there is none */
  address(): string {
    if (this.stateValue.status !== "open" || this.stateValue.url === null) throw new Error("The game is not reachable now")
    return this.stateValue.url
  }

  /** Ends the forward and forgets the port (Stop, a disconnect, a quit). Synchronous. */
  stop(): void {
    this.close()
    this.port = null
    if (this.stateValue.status !== "idle") this.publish(InitialGameForwardState)
  }

  private close(): void {
    this.generation++
    const killOpening = this.killOpening
    const handle = this.handle
    this.killOpening = null
    this.handle = null
    killOpening?.()
    handle?.kill()
  }

  private connect(port: number): void {
    const remote = this.deps.remote()
    if (remote === null) {
      this.publish({ status: "lost", url: null, message: NoSshReason })
      return
    }
    const generation = ++this.generation
    this.publish({ status: "connecting", url: null, message: null })
    let opening: Promise<ForwardHandle>
    try {
      opening = this.open({
        settings: remote,
        remotePort: port,
        signal: this.deps.signal,
        onSpawned: (kill) => {
          if (generation === this.generation) this.killOpening = kill
          else kill()
        },
      })
    } catch (e) {
      this.publish({ status: "lost", url: null, message: messageOf(e) })
      return
    }
    opening.then(
      (handle) => {
        if (generation !== this.generation) {
          // Stopped, or replaced, while ssh was connecting: this one is nobody's
          handle.kill()
          return
        }
        this.killOpening = null
        this.handle = handle
        const url = `http://127.0.0.1:${handle.localPort}/`
        this.deps.log?.(`Game forward open: ${url} reaches the host's port ${port}`)
        this.publish({ status: "open", url, message: null })
        handle.onExit((exit) => {
          if (this.handle !== handle) return
          this.handle = null
          this.publish({ status: "lost", url: null, message: `ssh ${describeExit(exit)}${handle.lastOutput}` })
        })
      },
      (e) => {
        if (generation !== this.generation) return
        this.killOpening = null
        this.publish({ status: "lost", url: null, message: messageOf(e) })
      }
    )
  }
}
