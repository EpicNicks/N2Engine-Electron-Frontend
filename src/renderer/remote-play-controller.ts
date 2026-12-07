// Remote Play in the page (frontend #105): the choices, Play and Stop, and decoding the stream the main process hands
// over. It lives as long as the editor, not as long as the panel, so hiding the panel doesn't cut the sound or lose the
// decoder's place. The decoders are given (WebCodecs in remote-play-panel.tsx), so this is unit tested in Node.
import { computed, signal } from "@preact/signals-core"
import { videoCodecString, type PlayStreamAudioConfig, type PlayStreamConfig } from "../protocol/play-stream"
import { DefaultRemotePlaySettings, checkRemotePlaySettings, type RemotePlaySettings } from "../protocol/remote-play"
import {
  InitialRemotePlayState,
  type RemotePlayApi,
  type RemotePlayAvailability,
  type RemotePlayPacket,
  type RemotePlayState,
} from "../shared/api"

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

export interface RemotePlayControllerDeps {
  api: RemotePlayApi
  createVideo(codec: string, config: PlayStreamConfig, output: (picture: DecodedPicture) => void, error: (e: unknown) => void): VideoSink
  createAudio(config: PlayStreamAudioConfig, error: (e: unknown) => void): AudioSink
  /** What was typed a moment ago reaches the host before it takes its snapshot */
  settle?(): Promise<void>
  onError(what: string, error: unknown): void
  storage?: Pick<Storage, "getItem" | "setItem">
}

/** Behind by this many pictures, the decoder starts over at a new keyframe instead of falling further back */
export const MaxVideoBacklog = 8
/** Decoder failures in a row before the play is given up on */
export const MaxVideoFailures = 3

const SettingsKey = "n2.remotePlay.settings"

export function describeRemotePlay(state: RemotePlayState): string {
  switch (state.status) {
    case "starting":
      return "Starting the game on the host..."
    case "connecting":
      return "Connecting to the game..."
    case "playing":
      return "Playing on the host"
    case "ended":
      return "The game ended"
    case "failed":
      return state.message ?? "Remote Play failed"
    default:
      return state.message ?? ""
  }
}

export class RemotePlayController {
  readonly state = signal<RemotePlayState>(InitialRemotePlayState)
  readonly availability = signal<RemotePlayAvailability>({ available: false, reason: null })
  readonly settings = signal<RemotePlaySettings>(DefaultRemotePlaySettings)
  readonly muted = signal(false)
  readonly active = computed(() => ["starting", "connecting", "playing"].includes(this.state.value.status))
  readonly live = computed(() => this.state.value.status === "playing")
  readonly text = computed(() => describeRemotePlay(this.state.value))

  private video: VideoSink | null = null
  private audio: AudioSink | null = null
  private waitingForKeyframe = false
  private failures = 0
  private draw: ((picture: DecodedPicture) => void) | null = null

  constructor(private readonly deps: RemotePlayControllerDeps) {
    this.settings.value = this.remembered()
    this.apply(deps.api.state())
    deps.api.onStateChange((state) => this.apply(state))
    deps.api.onPacket((packet) => this.take(packet))
  }

  /** The connection changed: asks the main process whether this one offers Remote Play */
  async refreshAvailability(): Promise<void> {
    try {
      this.availability.value = await this.deps.api.availability()
    } catch (e) {
      this.availability.value = { available: false, reason: e instanceof Error ? e.message : String(e) }
    }
  }

  choose(patch: Partial<RemotePlaySettings>): void {
    const next = checkRemotePlaySettings({ ...this.settings.peek(), ...patch })
    this.settings.value = next
    try {
      this.deps.storage?.setItem(SettingsKey, JSON.stringify(next))
    } catch {
      // Not remembered, then
    }
  }

  async start(): Promise<void> {
    if (this.active.peek()) return
    try {
      await this.deps.settle?.()
      await this.deps.api.start(this.settings.peek())
    } catch (e) {
      this.deps.onError("Remote Play couldn't start", e)
    }
  }

  async stop(): Promise<void> {
    try {
      await this.deps.api.stop()
    } catch (e) {
      this.deps.onError("Failed to stop Remote Play", e)
    }
  }

  setMuted(muted: boolean): void {
    this.muted.value = muted
    this.audio?.setMuted(muted)
  }

  /** Where the pictures go (the panel's canvas), until the returned function is called */
  attach(draw: (picture: DecodedPicture) => void): () => void {
    this.draw = draw
    // A new canvas is blank, and a still game sends little: ask for a whole picture
    this.restartVideo()
    return () => {
      if (this.draw === draw) this.draw = null
    }
  }

  private apply(state: RemotePlayState): void {
    const before = this.state.peek()
    this.state.value = state
    if (state.id !== before.id || state.status !== "playing") this.closeDecoders()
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
    if (!this.live.peek()) return
    this.video?.close()
    this.video = null
    this.askForKeyframe()
  }

  private askForKeyframe(): void {
    if (this.waitingForKeyframe) return
    this.waitingForKeyframe = true
    this.deps.api.requestKeyframe().catch((e) => this.deps.onError("Failed to ask the game for a picture", e))
  }

  private take(packet: RemotePlayPacket): void {
    const state = this.state.peek()
    if (state.status !== "playing" || state.config === null || packet.id !== state.id) return
    if (packet.kind === "video") this.takeVideo(state.config, packet)
    else this.takeAudio(state.config, packet)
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
    this.deps.onError("This computer couldn't decode the game's video (try another codec)", e)
    void this.stop()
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
        this.audio = this.deps.createAudio(config.audio, (e) => console.error("Remote Play's audio:", e))
        this.audio.setMuted(this.muted.peek())
      }
      this.audio.decode(packet)
    } catch (e) {
      // The game stays playable without sound; the next packet tries a new decoder
      console.error("Remote Play's audio:", e)
      this.audio?.close()
      this.audio = null
    }
  }

  private remembered(): RemotePlaySettings {
    try {
      const text = this.deps.storage?.getItem(SettingsKey)
      return text ? checkRemotePlaySettings(JSON.parse(text)) : DefaultRemotePlaySettings
    } catch {
      return DefaultRemotePlaySettings
    }
  }
}
