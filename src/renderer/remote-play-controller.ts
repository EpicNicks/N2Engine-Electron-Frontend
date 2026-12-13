// Remote Play in the page (frontend #105): the choices, Play and Stop, and decoding the stream the main process hands
// over. It lives as long as the editor, not as long as the panel, so hiding the panel doesn't cut the sound or lose the
// decoder's place. The decoders are given (WebCodecs in remote-play-panel.tsx), so this is unit tested in Node.
import { computed, signal } from "@preact/signals-core"
import type { PlayStreamAudioConfig, PlayStreamConfig } from "../protocol/play-stream"
import { DefaultRemotePlaySettings, checkRemotePlaySettings, type RemotePlaySettings } from "../protocol/remote-play"
import {
  InitialRemotePlayState,
  type RemotePlayApi,
  type RemotePlayAvailability,
  type RemotePlayState,
} from "../shared/api"
import { StreamDecoder, type AudioSink, type DecodedPicture, type VideoSink } from "./stream-decoder"

export { MaxVideoBacklog, MaxVideoFailures, type AudioSink, type DecodedPicture, type VideoSink } from "./stream-decoder"

export interface RemotePlayControllerDeps {
  api: RemotePlayApi
  createVideo(codec: string, config: PlayStreamConfig, output: (picture: DecodedPicture) => void, error: (e: unknown) => void): VideoSink
  createAudio(config: PlayStreamAudioConfig, error: (e: unknown) => void): AudioSink
  /** What was typed a moment ago reaches the host before it takes its snapshot */
  settle?(): Promise<void>
  onError(what: string, error: unknown): void
  storage?: Pick<Storage, "getItem" | "setItem">
}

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

  private readonly decoder: StreamDecoder

  constructor(private readonly deps: RemotePlayControllerDeps) {
    this.decoder = new StreamDecoder({
      createVideo: deps.createVideo,
      createAudio: deps.createAudio,
      requestKeyframe: () => deps.api.requestKeyframe(),
      onError: deps.onError,
      onUndecodable: (e) => {
        deps.onError("This computer couldn't decode the game's video (try another codec)", e)
        void this.stop()
      },
      label: "Remote Play",
    })
    this.settings.value = this.remembered()
    this.apply(deps.api.state())
    deps.api.onStateChange((state) => this.apply(state))
    deps.api.onPacket((packet) => this.decoder.take(packet))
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
    this.decoder.setMuted(muted)
  }

  /** Where the pictures go (the panel's canvas), until the returned function is called */
  attach(draw: (picture: DecodedPicture) => void): () => void {
    return this.decoder.attach(draw)
  }

  private apply(state: RemotePlayState): void {
    this.state.value = state
    if (state.status === "playing" && state.config !== null) this.decoder.play(state.id, state.config)
    else this.decoder.stop()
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
