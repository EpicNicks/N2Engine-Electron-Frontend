// A local game that streams (PlayState.stream: a play host built with the encoders, main/play-stream-reader.ts): its
// pictures and sound arrive as video and Opus and are decoded here (stream-decoder.ts, WebCodecs), instead of being
// asked for frame by frame as raw RGBA (RenderFrame) and polled (GetAudio). The viewport draws the pictures
// (viewport-panel.tsx); input still goes through SendInput, as for a game drawn frame by frame. It lives as long as the
// editor, so a viewport that comes and goes keeps the decoders. No DOM: the decoders are given, so it is unit tested.
import { computed, effect, type ReadonlySignal } from "@preact/signals-core"
import type { PlayStreamAudioConfig, PlayStreamConfig } from "../protocol/play-stream"
import type { PlayApi, PlayState } from "../shared/api"
import { StreamDecoder, type AudioSink, type DecodedPicture, type VideoSink } from "./stream-decoder"

export interface LocalPlayStreamDeps {
  api: Pick<PlayApi, "onStreamPacket" | "requestKeyframe">
  /** The play controller's state */
  state: ReadonlySignal<PlayState>
  /** The editor's mute (AudioController.muted) */
  muted: ReadonlySignal<boolean>
  createVideo(
    codec: string,
    config: PlayStreamConfig,
    output: (picture: DecodedPicture) => void,
    error: (e: unknown) => void
  ): VideoSink
  createAudio(config: PlayStreamAudioConfig, error: (e: unknown) => void): AudioSink
  onError(what: string, error: unknown): void
}

export class LocalPlayStream {
  /** The live game's stream, or null when no game is live or it is drawn frame by frame */
  readonly config: ReadonlySignal<PlayStreamConfig | null>
  /** Whether the live game is streamed (a boolean, so what follows it doesn't run again at each state push) */
  readonly streamed: ReadonlySignal<boolean>
  private readonly decoder: StreamDecoder
  private readonly stops: Array<() => void> = []

  constructor(deps: LocalPlayStreamDeps) {
    this.decoder = new StreamDecoder({
      createVideo: deps.createVideo,
      createAudio: deps.createAudio,
      requestKeyframe: () => deps.api.requestKeyframe(),
      onError: deps.onError,
      // The game keeps running (it can be stopped); only its picture is lost
      onUndecodable: (e) => deps.onError("This computer couldn't decode the game's video", e),
      label: "The game",
    })
    this.config = computed(() => {
      const state = deps.state.value
      return (state.status === "playing" || state.status === "paused") && state.stream ? state.stream : null
    })
    this.streamed = computed(() => this.config.value !== null)
    deps.api.onStreamPacket((packet) => this.decoder.take(packet))
    this.stops.push(
      effect(() => {
        const config = this.config.value
        const launch = deps.state.peek().launch
        if (config) this.decoder.play(launch, config)
        else this.decoder.stop()
      }),
      effect(() => this.decoder.setMuted(deps.muted.value))
    )
  }

  /** Where the pictures go (the viewport's canvas), until the returned function is called */
  attach(draw: (picture: DecodedPicture) => void): () => void {
    return this.decoder.attach(draw)
  }

  dispose(): void {
    this.stops.splice(0).forEach((stop) => stop())
    this.decoder.stop()
  }
}
