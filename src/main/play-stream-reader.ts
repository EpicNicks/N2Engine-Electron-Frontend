// A local game's stream (Play with a host built with the encoders: engine --stream-token-env, the wire of
// protocol/play-stream.ts). The play child serves its picture as video and its sound as Opus on a loopback port of its
// own; this connects, says Hello with the stream's token, and hands each packet on: the page decodes them with WebCodecs,
// as Remote Play's are. Far less to move than RenderFrame's raw RGBA (a 2560x1440 frame is 14.7 MB), so a large or
// fullscreen view keeps its frame rate. Input still goes through the child's editor connection (SendInput), so the
// view's input, mouse capture and Pause and Step work as before. The token never reaches the page. Node only.
import * as net from "net"
import {
  PlayStreamPacket,
  PlayStreamParser,
  encodePlayStreamPacket,
  parsePlayStreamAudio,
  parsePlayStreamConfig,
  parsePlayStreamVideo,
  type PlayStreamAudio,
  type PlayStreamConfig,
  type PlayStreamVideo,
} from "../protocol/play-stream"

export interface PlayStreamReaderDeps {
  /** The Config packet: the first after Hello */
  onConfig(config: PlayStreamConfig): void
  onVideo(video: PlayStreamVideo): void
  onAudio(audio: PlayStreamAudio): void
  /** The stream ended by itself: why (the game quit, or the stream broke). Not called after close() */
  onClosed(reason: string): void
  connect?: (port: number) => net.Socket
  log?: (message: string) => void
}

/** The child's address: it listens on loopback only */
const StreamAddress = "127.0.0.1"

export class PlayStreamReader {
  private readonly socket: net.Socket
  private ended = false
  private configured = false

  constructor(port: number, token: string, private readonly deps: PlayStreamReaderDeps) {
    const socket = (deps.connect ?? ((p) => net.connect(p, StreamAddress)))(port)
    this.socket = socket
    socket.setNoDelay(true)
    const parser = new PlayStreamParser()
    socket.on("connect", () => socket.write(encodePlayStreamPacket(PlayStreamPacket.Hello, new TextEncoder().encode(token))))
    socket.on("data", (chunk: Buffer) => {
      if (this.ended) return
      try {
        for (const { type, body } of parser.push(chunk)) this.take(type, body)
      } catch (e) {
        this.end(`The game's stream broke: ${e instanceof Error ? e.message : String(e)}`)
      }
    })
    socket.on("error", (e) => deps.log?.(`The game's stream: ${e.message}`))
    socket.on("close", () => this.end(this.configured ? "The game's stream closed" : "The game's stream closed before it sent anything"))
  }

  /** The page's decoder wants to start over: the next picture is a keyframe */
  requestKeyframe(): void {
    if (!this.ended && this.configured) this.socket.write(encodePlayStreamPacket(PlayStreamPacket.KeyframeRequest))
  }

  /** Ends the stream (a play host started with --exit-on-disconnect then quits: its viewer left) */
  close(): void {
    if (this.ended) return
    this.ended = true
    this.socket.destroy()
  }

  private take(type: number, body: Uint8Array): void {
    if (type === PlayStreamPacket.Config) {
      this.configured = true
      this.deps.onConfig(parsePlayStreamConfig(body))
    } else if (!this.configured) {
      return
    } else if (type === PlayStreamPacket.Video) {
      this.deps.onVideo(parsePlayStreamVideo(body))
    } else if (type === PlayStreamPacket.Audio) {
      this.deps.onAudio(parsePlayStreamAudio(body))
    }
    // A packet type this editor does not know is a later host's: skipped
  }

  private end(reason: string): void {
    if (this.ended) return
    this.ended = true
    this.socket.destroy()
    this.deps.onClosed(reason)
  }
}
