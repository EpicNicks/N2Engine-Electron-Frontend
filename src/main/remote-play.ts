// Remote Play (frontend #105, protocol 1.44.0): the host plays the open scene in a child of its own and streams it.
// This asks the host to start and stop it, reaches the child's port the way chosen under Reach the game (a second ssh
// forward, or through the editor), says Hello with the host's token and moves the packets: pictures and sound to the
// page, input back. The token and the port never reach the page. Node only (no Electron): unit tested with fakes.
import * as net from "net"
import type { InputEvent, RemotePlayInfo } from "../protocol/protocol.generated"
import {
  MaxPlayStreamInput,
  PlayStreamPacket,
  PlayStreamParser,
  encodePlayStreamPacket,
  parsePlayStreamAudio,
  parsePlayStreamConfig,
  parsePlayStreamVideo,
} from "../protocol/play-stream"
import type { RemotePlaySettings } from "../protocol/remote-play"
import { closedBuildReason } from "../protocol/remote-build"
import type { GameForwardState, RemotePlayPacket, RemotePlayState } from "../shared/api"
import { InitialRemotePlayState } from "../shared/api"

/** What the session needs of the engine client */
export interface RemotePlayClient {
  remotePlayStart(scenePath: string, settings: RemotePlaySettings): Promise<RemotePlayInfo>
  remotePlayStop(): Promise<RemotePlayInfo>
  getRemotePlay(): Promise<RemotePlayInfo>
}

/** The way to the child's port (a ReachingForward of its own); its states come back through forwardChanged */
export interface StreamForward {
  follow(port: number | null): void
  stop(): void
}

export interface RemotePlayDeps {
  /** The connected client of a host with the remotePlay capability, or null */
  client: () => RemotePlayClient | null
  forward: () => StreamForward
  publish: (state: RemotePlayState) => void
  /** One picture or one piece of sound, for the page */
  packet: (packet: RemotePlayPacket) => void
  connect?: (port: number) => net.Socket
  /** How often the host is asked while the child starts (default 250 ms) */
  pollMs?: number
  log?: (message: string) => void
}

export const NoRemotePlayReason =
  "Remote Play needs a connection to a host that has the remotePlay capability (a Linux host built with it, protocol 1.44.0)"

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e))

/** The host's words for why it refused */
function refusal(info: RemotePlayInfo): string {
  if (!info.allowed) return closedBuildReason(info as unknown as Parameters<typeof closedBuildReason>[0])
  return info.error ?? "The host did not start the game"
}

export class RemotePlaySession {
  private stateValue: RemotePlayState = InitialRemotePlayState
  /** Bumped by every start and end: what belongs to an older one is ignored */
  private generation = 0
  private socket: net.Socket | null = null
  private forward: StreamForward | null = null
  private token = ""

  constructor(private readonly deps: RemotePlayDeps) {}

  get state(): RemotePlayState {
    return this.stateValue
  }

  get active(): boolean {
    const status = this.stateValue.status
    return status === "starting" || status === "connecting" || status === "playing"
  }

  private publish(patch: Partial<RemotePlayState>): void {
    this.stateValue = { ...this.stateValue, ...patch }
    this.deps.publish(this.stateValue)
  }

  /** Plays the host's open scene. Resolves once the host's child runs (the picture follows); rejects with why not. */
  async start(settings: RemotePlaySettings): Promise<void> {
    if (this.active) throw new Error("A remote play is already running")
    const client = this.deps.client()
    if (client === null) throw new Error(NoRemotePlayReason)
    const generation = ++this.generation
    const overtaken = (): boolean => generation !== this.generation
    this.publish({
      ...InitialRemotePlayState,
      status: "starting",
      id: this.stateValue.id + 1,
    })
    try {
      let info = await client.remotePlayStart("", settings)
      if (overtaken()) return
      if (!info.allowed || !info.ok) throw new Error(refusal(info))
      while (info.status === "starting") {
        await new Promise((resolve) => setTimeout(resolve, this.deps.pollMs ?? 250))
        if (overtaken()) return
        info = await client.getRemotePlay()
        if (overtaken()) return
        if (!info.allowed || !info.ok) throw new Error(refusal(info))
      }
      const { port, token } = info
      if (info.status !== "running" || token === undefined || port === undefined || !Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error(info.error ?? "The game ended before it could be shown")
      }
      this.token = token
      this.publish({ status: "connecting", renderer: info.renderer ?? null, note: info.note ?? null })
      this.forward = this.deps.forward()
      this.forward.follow(port)
    } catch (e) {
      if (overtaken()) return
      this.end("failed", messageOf(e))
      throw e
    }
  }

  /** The forward's state: once it is open the stream is read; a lost one ends the play */
  forwardChanged(state: GameForwardState): void {
    if (!this.active || this.forward === null) return
    if (state.status === "lost") {
      this.end("failed", state.message ?? "The way to the game was lost")
      return
    }
    if (state.status !== "open" || state.url === null || this.socket !== null) return
    this.read(Number(new URL(state.url).port))
  }

  private read(port: number): void {
    const generation = this.generation
    const socket = (this.deps.connect ?? ((p) => net.connect(p, "127.0.0.1")))(port)
    this.socket = socket
    socket.setNoDelay(true)
    const parser = new PlayStreamParser()
    socket.on("connect", () => socket.write(encodePlayStreamPacket(PlayStreamPacket.Hello, new TextEncoder().encode(this.token))))
    socket.on("data", (chunk: Buffer) => {
      if (generation !== this.generation) return
      try {
        for (const { type, body } of parser.push(chunk)) this.take(type, body)
      } catch (e) {
        this.end("failed", messageOf(e))
      }
    })
    socket.on("error", (e) => this.deps.log?.(`Remote Play's stream: ${e.message}`))
    socket.on("close", () => {
      if (generation === this.generation) void this.closed(generation)
    })
  }

  private take(type: number, body: Uint8Array): void {
    const id = this.stateValue.id
    if (type === PlayStreamPacket.Config) {
      this.publish({ status: "playing", config: parsePlayStreamConfig(body) })
    } else if (this.stateValue.status !== "playing") {
      return
    } else if (type === PlayStreamPacket.Video) {
      this.deps.packet({ kind: "video", id, ...parsePlayStreamVideo(body) })
    } else if (type === PlayStreamPacket.Audio) {
      this.deps.packet({ kind: "audio", id, ...parsePlayStreamAudio(body) })
    }
    // A packet type this editor does not know is a later host's: skipped
  }

  /** The stream closed by itself: the host says whether the game ended or failed */
  private async closed(generation: number): Promise<void> {
    const wasPlaying = this.stateValue.status === "playing"
    let error: string | undefined
    try {
      error = (await this.deps.client()?.getRemotePlay())?.error
    } catch (e) {
      error = messageOf(e)
    }
    if (generation !== this.generation) return
    if (error !== undefined) this.end("failed", error)
    else if (wasPlaying) this.end("ended", "The game ended")
    else this.end("failed", "The game's stream closed before it sent a picture")
  }

  /** Sends the page's input to the game; dropped while there is no picture */
  input(events: InputEvent[]): void {
    if (this.stateValue.status !== "playing" || this.socket === null) return
    const body = new TextEncoder().encode(JSON.stringify(events))
    if (body.length >= MaxPlayStreamInput) throw new Error("Too much input at once")
    this.socket.write(encodePlayStreamPacket(PlayStreamPacket.Input, body))
  }

  /** The page's decoder wants to start over */
  requestKeyframe(): void {
    if (this.stateValue.status !== "playing" || this.socket === null) return
    this.socket.write(encodePlayStreamPacket(PlayStreamPacket.KeyframeRequest))
  }

  /** Ends the play (the Stop button, a disconnect, a quit). Also asks the host, which is no error when it has none. */
  stop(message: string | null = null): void {
    if (this.stateValue.status === "idle") return
    this.end("idle", message)
  }

  private end(status: RemotePlayState["status"], message: string | null): void {
    this.generation++
    const socket = this.socket
    this.socket = null
    socket?.destroy()
    this.forward?.stop()
    this.forward = null
    this.token = ""
    // A child nobody will watch is not left drawing
    this.deps.client()?.remotePlayStop().catch((e) => this.deps.log?.(`Couldn't stop the remote play: ${messageOf(e)}`))
    this.publish({ status, message, config: null })
  }
}
