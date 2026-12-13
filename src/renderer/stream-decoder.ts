// Decoding a game's stream in the page (the wire of protocol/play-stream.ts): the pictures with a video decoder, drawn
// where attach() says, and the sound with an audio decoder. Shared by Remote Play (remote-play-controller.ts) and a
// local game that streams (local-play-stream.ts). A decoder can only start at a keyframe, so one is asked for whenever
// the picture starts over: a new canvas, a decoder that fell behind or failed. The decoders are given (WebCodecs in
// remote-play-panel.tsx), so this is unit tested in Node.
import { videoCodecString, type PlayStreamAudioConfig, type PlayStreamConfig } from "../protocol/play-stream"
import type { RemotePlayPacket } from "../shared/api"

export interface VideoSink {
  /** Pictures waiting to be decoded */
  readonly backlog: number
  decode(packet: { keyframe: boolean; timestamp: number; data: Uint8Array }): void
  close(): void
}

export interface AudioSink {
  decode(packet: { timestamp: number; data: Uint8Array }): void
  setMuted(muted: boolean): void
  close(): void
}

/** A decoded picture; close() is called once it is drawn or dropped */
export interface DecodedPicture {
  close(): void
}

export interface StreamDecoderDeps {
  createVideo(
    codec: string,
    config: PlayStreamConfig,
    output: (picture: DecodedPicture) => void,
    error: (e: unknown) => void
  ): VideoSink
  createAudio(config: PlayStreamAudioConfig, error: (e: unknown) => void): AudioSink
  /** Asks the game for a keyframe */
  requestKeyframe(): Promise<void>
  onError(what: string, error: unknown): void
  /** The video failed MaxVideoFailures times in a row: the stream is of no use (Remote Play stops) */
  onUndecodable(error: unknown): void
  /** Names the stream in console lines ("Remote Play", "The game") */
  label: string
}

/** Behind by this many pictures, the decoder starts over at a new keyframe instead of falling further back */
export const MaxVideoBacklog = 8
/** Decoder failures in a row before the stream is given up on */
export const MaxVideoFailures = 3

export class StreamDecoder {
  private id: number | null = null
  private config: PlayStreamConfig | null = null
  private video: VideoSink | null = null
  private audio: AudioSink | null = null
  private waitingForKeyframe = false
  private failures = 0
  private muted = false
  private draw: ((picture: DecodedPicture) => void) | null = null

  constructor(private readonly deps: StreamDecoderDeps) {}

  /**
   * The stream of game `id` with this config. Another id starts the decoders over; the same id keeps them (a state
   * pushed again arrives as a new object with the same config: a game's stream doesn't change its config)
   */
  play(id: number, config: PlayStreamConfig): void {
    if (this.id === id && this.config !== null) {
      this.config = config
      return
    }
    this.closeDecoders()
    this.id = id
    this.config = config
  }

  /** No stream: the decoders close */
  stop(): void {
    this.closeDecoders()
    this.id = null
    this.config = null
  }

  get playing(): boolean {
    return this.config !== null
  }

  setMuted(muted: boolean): void {
    this.muted = muted
    this.audio?.setMuted(muted)
  }

  /** Where the pictures go (a canvas), until the returned function is called */
  attach(draw: (picture: DecodedPicture) => void): () => void {
    this.draw = draw
    // A new canvas is blank, and a still game sends little: ask for a whole picture
    this.restartVideo()
    return () => {
      if (this.draw === draw) this.draw = null
    }
  }

  take(packet: RemotePlayPacket): void {
    const config = this.config
    if (config === null || packet.id !== this.id) return
    if (packet.kind === "video") this.takeVideo(config, packet)
    else this.takeAudio(config, packet)
  }

  private closeDecoders(): void {
    this.video?.close()
    this.video = null
    this.audio?.close()
    this.audio = null
    this.waitingForKeyframe = false
    this.failures = 0
  }

  private restartVideo(): void {
    if (this.config === null) return
    this.video?.close()
    this.video = null
    this.askForKeyframe()
  }

  private askForKeyframe(): void {
    if (this.waitingForKeyframe) return
    this.waitingForKeyframe = true
    this.deps.requestKeyframe().catch((e) => this.deps.onError("Failed to ask the game for a picture", e))
  }

  private takeVideo(config: PlayStreamConfig, packet: Extract<RemotePlayPacket, { kind: "video" }>): void {
    if (this.video !== null && this.video.backlog > MaxVideoBacklog) {
      this.video.close()
      this.video = null
    }
    try {
      if (this.video === null) {
        // A decoder can only start at a keyframe
        const codec = packet.keyframe ? videoCodecString(config, packet.data) : null
        if (codec === null) {
          this.askForKeyframe()
          return
        }
        const video: VideoSink = this.deps.createVideo(
          codec,
          config,
          (picture) => this.show(picture),
          (e) => {
            if (this.video === video) this.videoFailed(e)
          }
        )
        this.video = video
      }
      if (packet.keyframe) this.waitingForKeyframe = false
      this.video.decode(packet)
    } catch (e) {
      this.videoFailed(e)
    }
  }

  private videoFailed(e: unknown): void {
    this.video?.close()
    this.video = null
    this.waitingForKeyframe = false
    if (++this.failures < MaxVideoFailures) {
      this.askForKeyframe()
      return
    }
    this.deps.onUndecodable(e)
  }

  private show(picture: DecodedPicture): void {
    this.failures = 0
    try {
      this.draw?.(picture)
    } finally {
      picture.close()
    }
  }

  private takeAudio(config: PlayStreamConfig, packet: Extract<RemotePlayPacket, { kind: "audio" }>): void {
    if (config.audio === null) return
    try {
      if (this.audio === null) {
        this.audio = this.deps.createAudio(config.audio, (e) => console.error(`${this.deps.label}'s audio:`, e))
        this.audio.setMuted(this.muted)
      }
      this.audio.decode(packet)
    } catch (e) {
      // The game stays playable without sound; the next packet tries a new decoder
      console.error(`${this.deps.label}'s audio:`, e)
      this.audio?.close()
      this.audio = null
    }
  }
}
