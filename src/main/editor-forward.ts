// Reaching a web game the remote host serves "Through the editor" (protocol 1.43.0, frontend #106): instead of a second
// ssh forward, the editor listens on this machine's loopback (127.0.0.1, a port the system picks) and carries each
// browser connection over its own connection to the host, as a stream of PortOpen, PortData and PortClose. The host
// connects each stream to the game it serves, on its own loopback, and to nothing else; the editor never names a port.
//
// The editor protocol is one request and one answer, so the host never pushes: this polls. One loop moves every
// stream's bytes: what a browser sent goes out in PortData (the host takes what fits in its window, the rest is sent
// again), and what the game sent comes back in the answers. A browser that reads slowly is not sent more (maxBytes 0)
// until its socket drains, and a browser that sends faster than the host takes is paused, so neither side's buffers
// grow without bound. When nothing moves, PortData on stream 0 asks which streams have bytes waiting, quickly after
// recent traffic and more slowly when the game has been quiet.
//
// Same surface as GameForward (Separate connection): follow the host's served port, Reconnect after a loss, the
// address, stop. Node only (no Electron): unit tested with a fake host.
import * as net from "net"
import type { PortInfo } from "../protocol/protocol.generated"
import type { GameForwardState } from "../shared/api"
import { InitialGameForwardState } from "../shared/api"

/** What the forward needs of the engine client */
export interface PortClient {
  portOpen(): Promise<PortInfo>
  portData(stream: number, maxBytes: number, data: Uint8Array): Promise<{ info: PortInfo; data: Uint8Array }>
  portClose(stream: number): Promise<PortInfo>
}

export interface EditorForwardDeps {
  /** The connected client of a host with the portForward capability, or null (not connected, or it lacks it) */
  client: () => PortClient | null
  /** Each change of the state (the main process sends it to the page) */
  publish: (state: GameForwardState) => void
  log?: (message: string) => void
  /** How long the loop waits between polls: just after traffic, and once the game has been quiet for a second */
  pollMs?: { busy: number; idle: number }
}

/** Why there is no forward when the host cannot carry the game */
export const NoPortClientReason =
  "The game is reached through the editor's connection, and this host cannot carry it (it lacks the portForward capability, protocol 1.43.0)"

/** The most asked for, or sent, in one PortData (the host's own cap is the same) */
export const PortChunk = 256 * 1024

/** A browser's bytes held for the host before its socket is paused */
const OutLimit = 256 * 1024

/** After this long without traffic the loop polls at the idle pace */
const QuietAfterMs = 1000

/** Resolves after the event loop has run its I/O once */
const nextTurn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e))

/** One browser connection and its stream on the host */
interface Connection {
  socket: net.Socket
  /** The host's stream id, once PortOpen answered */
  stream: number | null
  /** The browser's bytes the host has not taken yet */
  out: Buffer[]
  outBytes: number
  /** The browser ended its side: once its bytes are delivered the stream is closed */
  ended: boolean
  /** The game may have more right now (the last answer was full) */
  more: boolean
  gone: boolean
}

export class EditorForward {
  private stateValue: GameForwardState = InitialGameForwardState
  private port: number | null = null
  private server: net.Server | null = null
  private readonly connections = new Set<Connection>()
  /** Bumped by every close: a loop or a callback of an older generation stops */
  private generation = 0
  /** The streams the host last said have bytes or an end waiting */
  private ready = new Set<number>()
  private lastTraffic = 0
  private wake: (() => void) | null = null
  private pumping = false

  constructor(private readonly deps: EditorForwardDeps) {}

  get state(): GameForwardState {
    return this.stateValue
  }

  /** The host's port being followed, or null */
  get followedPort(): number | null {
    return this.port
  }

  /** How many browser connections are open (for tests and the log) */
  get connectionCount(): number {
    return this.connections.size
  }

  private publish(state: GameForwardState): void {
    this.stateValue = state
    this.deps.publish(state)
  }

  /** The port the host serves the game on now (null: it does not serve); a new port starts again with no connection */
  follow(port: number | null): void {
    if (port === this.port) return
    this.close()
    this.port = port
    if (port === null) {
      if (this.stateValue.status !== "idle") this.publish(InitialGameForwardState)
      return
    }
    this.listen()
  }

  /** Listens again after a loss while the host still serves */
  reconnect(): GameForwardState {
    if (this.port === null) throw new Error("No game is being served")
    if (this.stateValue.status === "open" || this.stateValue.status === "connecting") return this.stateValue
    this.close()
    this.listen()
    return this.stateValue
  }

  /** The local address while it is open, else an Error saying why there is none */
  address(): string {
    if (this.stateValue.status !== "open" || this.stateValue.url === null) throw new Error("The game is not reachable now")
    return this.stateValue.url
  }

  /** Ends every connection and forgets the port (Stop, a disconnect, a quit). Synchronous. */
  stop(): void {
    this.close()
    this.port = null
    if (this.stateValue.status !== "idle") this.publish(InitialGameForwardState)
  }

  private close(): void {
    this.generation++
    const client = this.deps.client()
    for (const connection of this.connections) {
      connection.gone = true
      connection.socket.destroy()
      // The host closes them too when the game stops or the session ends; this is for a Stop while it still serves
      if (connection.stream !== null && client !== null) client.portClose(connection.stream).catch(() => undefined)
    }
    this.connections.clear()
    this.ready.clear()
    this.server?.close()
    this.server = null
    this.wakeLoop()
  }

  private lose(generation: number, message: string): void {
    if (generation !== this.generation) return
    this.close()
    this.publish({ status: "lost", url: null, message })
  }

  private listen(): void {
    if (this.deps.client() === null) {
      this.publish({ status: "lost", url: null, message: NoPortClientReason })
      return
    }
    const generation = ++this.generation
    this.publish({ status: "connecting", url: null, message: null })
    const server = net.createServer((socket) => this.accept(generation, socket))
    this.server = server
    server.on("error", (e) => this.lose(generation, `Couldn't listen for the game on this computer: ${messageOf(e)}`))
    server.listen(0, "127.0.0.1", () => {
      if (generation !== this.generation) return
      const address = server.address()
      if (address === null || typeof address === "string") {
        this.lose(generation, "Couldn't listen for the game on this computer")
        return
      }
      const url = `http://127.0.0.1:${address.port}/`
      this.deps.log?.(`Game reached through the editor: ${url} reaches the host's port ${this.port}`)
      this.publish({ status: "open", url, message: null })
    })
  }

  private accept(generation: number, socket: net.Socket): void {
    if (generation !== this.generation) {
      socket.destroy()
      return
    }
    socket.setNoDelay(true)
    const connection: Connection = { socket, stream: null, out: [], outBytes: 0, ended: false, more: false, gone: false }
    this.connections.add(connection)
    socket.on("data", (chunk: Buffer) => {
      connection.out.push(chunk)
      connection.outBytes += chunk.length
      if (connection.outBytes >= OutLimit) socket.pause()
      this.wakeLoop()
    })
    socket.on("end", () => {
      connection.ended = true
      this.wakeLoop()
    })
    socket.on("drain", () => this.wakeLoop())
    socket.on("error", () => undefined)
    socket.on("close", () => this.drop(connection))

    const client = this.deps.client()
    if (client === null) {
      this.lose(generation, NoPortClientReason)
      return
    }
    client.portOpen().then(
      (info) => {
        if (generation !== this.generation || connection.gone) {
          if (info.ok && info.stream !== undefined) client.portClose(info.stream).catch(() => undefined)
          return
        }
        if (!info.ok || info.stream === undefined) {
          // This browser connection could not reach the game (the reason is the host's); the page sees it fail
          this.deps.log?.(`The host did not open a stream to the game: ${info.error ?? info.reason}`)
          connection.gone = true
          this.connections.delete(connection)
          socket.destroy()
          return
        }
        connection.stream = info.stream
        this.startLoop()
      },
      (e) => this.lose(generation, `The editor's connection to the host failed: ${messageOf(e)}`)
    )
  }

  /** The browser's socket closed: its stream goes too */
  private drop(connection: Connection): void {
    if (connection.gone) return
    connection.gone = true
    this.connections.delete(connection)
    if (connection.stream !== null) this.deps.client()?.portClose(connection.stream).catch(() => undefined)
  }

  private wakeLoop(): void {
    const wake = this.wake
    this.wake = null
    wake?.()
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.wake = null
        resolve()
      }, ms)
      this.wake = () => {
        clearTimeout(timer)
        resolve()
      }
    })
  }

  private startLoop(): void {
    if (this.pumping) {
      this.wakeLoop()
      return
    }
    this.pumping = true
    const generation = this.generation
    this.loop(generation)
      .catch((e) => this.lose(generation, `The editor's connection to the host failed: ${messageOf(e)}`))
      .finally(() => {
        this.pumping = false
        // A stream that opened while this loop was ending (startLoop found it still running), or a newer generation's
        if ([...this.connections].some((c) => c.stream !== null && !c.gone)) this.startLoop()
      })
  }

  private async loop(generation: number): Promise<void> {
    const busy = this.deps.pollMs?.busy ?? 15
    const idle = this.deps.pollMs?.idle ?? 100
    while (generation === this.generation) {
      const active = [...this.connections].filter((c) => c.stream !== null && !c.gone)
      if (active.length === 0) return
      const client = this.deps.client()
      if (client === null) {
        this.lose(generation, NoPortClientReason)
        return
      }
      let moved = false
      for (const connection of active) {
        if (generation !== this.generation) return
        if (connection.gone || connection.stream === null) continue
        const wanted = connection.outBytes > 0 || connection.more || this.ready.has(connection.stream)
        if (wanted && (await this.exchange(client, connection))) moved = true
        if (connection.ended && connection.outBytes === 0 && !connection.gone) this.finish(client, connection)
      }
      if (moved) {
        this.lastTraffic = Date.now()
        // Let the sockets run (a browser's bytes in, a written answer out) before the next round: a host that answers
        // at once would otherwise keep this loop on promises alone and starve them
        await nextTurn()
        continue
      }
      if (generation !== this.generation) return
      // Nothing moved: ask which streams have something waiting, then wait a little if none has
      const status = await client.portData(0, 0, new Uint8Array(0))
      if (generation !== this.generation) return
      if (!status.info.ok) {
        this.lose(generation, status.info.error ?? status.info.reason)
        return
      }
      this.ready = new Set(status.info.ready ?? [])
      // Go again at once only for a ready stream whose browser can take more; one that can't is woken by its drain
      if (active.some((c) => !c.gone && c.stream !== null && this.ready.has(c.stream) && this.canTake(c))) {
        await nextTurn()
        continue
      }
      await this.sleep(Date.now() - this.lastTraffic < QuietAfterMs ? busy : idle)
    }
  }

  /** Whether the browser has written enough of what it was sent to be sent more */
  private canTake(connection: Connection): boolean {
    return connection.socket.writableLength < PortChunk
  }

  /** One PortData for one stream; whether any byte moved */
  private async exchange(client: PortClient, connection: Connection): Promise<boolean> {
    const stream = connection.stream as number
    const outgoing = connection.outBytes > 0 ? Buffer.concat(connection.out).subarray(0, PortChunk) : new Uint8Array(0)
    // A browser that reads slowly is not sent more until it drains
    const maxBytes = this.canTake(connection) ? PortChunk : 0
    const answer = await client.portData(stream, maxBytes, outgoing)
    if (connection.gone) return false
    this.ready = new Set(answer.info.ready ?? [])
    if (!answer.info.ok) {
      // The stream is gone on the host (the game moved or stopped): this browser connection ends
      this.end(connection, false)
      return false
    }
    const accepted = Math.min(answer.info.accepted ?? 0, outgoing.length)
    if (accepted > 0) {
      const rest = Buffer.concat(connection.out).subarray(accepted)
      connection.out = rest.length > 0 ? [rest] : []
      connection.outBytes = rest.length
      if (connection.outBytes < OutLimit && connection.socket.isPaused()) connection.socket.resume()
    }
    if (answer.data.length > 0) connection.socket.write(answer.data)
    connection.more = maxBytes > 0 && answer.data.length >= maxBytes
    if (answer.info.closed === true) {
      // The game closed it (everything it sent was delivered above), or the host's connection to it failed
      this.end(connection, answer.info.error === undefined)
      return true
    }
    return accepted > 0 || answer.data.length > 0
  }

  /** The browser ended and everything it sent went out: the stream closes, and so does the socket once it is written */
  private finish(client: PortClient, connection: Connection): void {
    const stream = connection.stream
    this.end(connection, true)
    if (stream !== null) client.portClose(stream).catch(() => undefined)
  }

  /** Forgets a connection whose stream is gone; gracefully (what was written is delivered first) or at once */
  private end(connection: Connection, graceful: boolean): void {
    connection.gone = true
    this.connections.delete(connection)
    if (graceful) connection.socket.end()
    else connection.socket.destroy()
  }
}
