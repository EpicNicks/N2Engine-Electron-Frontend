// The Remote Play panel (frontend #105): the host's game on a canvas, with its codec, size and bit rate, Stop, mute and
// mouse capture. Input over the picture goes to the game, as in the viewport (play-input.ts). Also the WebCodecs
// decoders the controller is given. DOM glue only.
import { useEffect, useRef, useState } from "preact/hooks"
import { JitterBuffer, applyFadeIn, resampleLinear } from "../audio-stream"
import type { PlayStreamAudioConfig, PlayStreamConfig } from "../protocol/play-stream"
import { RemotePlayBitrates, RemotePlayCodecs, RemotePlaySizes, type RemotePlayCodec } from "../protocol/remote-play"
import { InputForwarder, scrollLines } from "./play-input"
import { MouseCapture } from "./play-capture"
import { MouseCaptureControl, attachMouseCapture } from "./play-capture-view"
import type { AudioSink, DecodedPicture, RemotePlayController, VideoSink } from "./remote-play-controller"
import { useApp } from "./ui"

export function webVideoDecoder(
  codec: string,
  config: PlayStreamConfig,
  output: (picture: DecodedPicture) => void,
  error: (e: unknown) => void
): VideoSink {
  const decoder = new VideoDecoder({ output: (frame) => output(frame), error })
  decoder.configure({ codec, codedWidth: config.width, codedHeight: config.height, optimizeForLatency: true })
  return {
    get backlog() {
      return decoder.decodeQueueSize
    },
    decode: ({ keyframe, timestamp, data }) =>
      decoder.decode(new EncodedVideoChunk({ type: keyframe ? "key" : "delta", timestamp, data })),
    close: () => {
      if (decoder.state !== "closed") decoder.close()
    },
  }
}

export function webAudioDecoder(config: PlayStreamAudioConfig, error: (e: unknown) => void): AudioSink {
  const context = new AudioContext({ latencyHint: "interactive" })
  const gain = context.createGain()
  gain.connect(context.destination)
  const buffer = new JitterBuffer()
  const play = (data: AudioData): void => {
    try {
      const decision = buffer.schedule(context.currentTime, data.numberOfFrames, data.sampleRate)
      if (!decision || decision.outputFrames <= 0) return
      const out = context.createBuffer(data.numberOfChannels, decision.outputFrames, data.sampleRate)
      for (let channel = 0; channel < data.numberOfChannels; channel++) {
        const plane = new Float32Array(data.numberOfFrames)
        data.copyTo(plane, { planeIndex: channel, format: "f32-planar" })
        const kept = plane.subarray(decision.skipFrames)
        const samples = new Float32Array(
          kept.length === decision.outputFrames ? kept : resampleLinear(kept, 1, decision.outputFrames)
        )
        applyFadeIn(samples, 1, decision.fadeInFrames)
        out.copyToChannel(samples, channel)
      }
      const source = context.createBufferSource()
      source.buffer = out
      source.connect(gain)
      source.start(decision.startTime)
    } finally {
      data.close()
    }
  }
  const decoder = new AudioDecoder({ output: play, error })
  decoder.configure({ codec: "opus", sampleRate: config.sampleRate, numberOfChannels: config.channels })
  context.resume().catch(() => undefined)
  return {
    decode: ({ timestamp, data }) => decoder.decode(new EncodedAudioChunk({ type: "key", timestamp, data })),
    setMuted: (muted) => {
      gain.gain.value = muted ? 0 : 1
    },
    close: () => {
      if (decoder.state !== "closed") decoder.close()
      context.close().catch(() => undefined)
    },
  }
}

/** The canvas the game is drawn on, and the input over it */
function RemoteGameView({ controller }: { controller: RemotePlayController }) {
  const { store } = useApp()
  const viewRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const [mouse, setMouse] = useState<MouseCapture | null>(null)
  const config = controller.state.value.config
  const live = controller.live.value

  useEffect(() => {
    const view = viewRef.current
    const canvas = canvasRef.current
    if (!view || !canvas) return
    const context = canvas.getContext("2d")
    const detachCanvas = controller.attach((picture) => context?.drawImage(picture as VideoFrame, 0, 0, canvas.width, canvas.height))
    const input = new InputForwarder({
      send: (events) => window.remotePlay.sendInput(events),
      schedule: (callback) => {
        const request = requestAnimationFrame(callback)
        return () => cancelAnimationFrame(request)
      },
      onError: (e) => store.reportError("Failed to send input to the game", e),
    })
    const { capture, detach } = attachMouseCapture(view, canvas, {
      input,
      live: () => controller.live.peek(),
      paused: () => false,
    })
    setMouse(capture)
    const onControl = (e: Event): boolean => !!(e.target as Element | null)?.closest?.(".viewport-tools")
    const onPointer = (kind: "down" | "up" | "move") => (e: PointerEvent): void => {
      if (!controller.live.peek() || onControl(e)) return
      if (kind === "down") {
        e.preventDefault()
        view.focus()
        if (!document.pointerLockElement) view.setPointerCapture(e.pointerId)
      } else if (kind === "up" && view.hasPointerCapture(e.pointerId)) {
        view.releasePointerCapture(e.pointerId)
      }
      capture.pointer(kind, e)
    }
    const down = onPointer("down")
    const move = onPointer("move")
    const up = onPointer("up")
    const onWheel = (e: WheelEvent): void => {
      if (!controller.live.peek()) return
      e.preventDefault()
      const lines = scrollLines(e.deltaX, e.deltaY, e.deltaMode)
      input.scroll(lines.x, lines.y)
    }
    const onKeyDown = (e: KeyboardEvent): void => {
      if (!controller.live.peek()) return
      // Ctrl+Escape leaves the game view, and Tab keeps moving the focus, so keyboard users aren't trapped in it
      if (e.code === "Escape" && e.ctrlKey) {
        e.preventDefault()
        input.releaseAll()
        view.blur()
        return
      }
      if (onControl(e)) return
      if (capture.takesKey(e.code, e.repeat)) return e.preventDefault()
      if (e.code === "Tab") return
      if (input.key(e.code, true)) e.preventDefault()
    }
    const onKeyUp = (e: KeyboardEvent): void => {
      if (controller.live.peek() && !onControl(e) && input.key(e.code, false)) e.preventDefault()
    }
    const onBlur = (): void => input.releaseAll()
    view.addEventListener("pointerdown", down)
    view.addEventListener("pointermove", move)
    view.addEventListener("pointerup", up)
    view.addEventListener("wheel", onWheel, { passive: false })
    view.addEventListener("keydown", onKeyDown)
    view.addEventListener("keyup", onKeyUp)
    view.addEventListener("blur", onBlur)
    window.addEventListener("blur", onBlur)
    return () => {
      detach()
      input.releaseAll()
      input.dispose()
      detachCanvas()
      view.removeEventListener("pointerdown", down)
      view.removeEventListener("pointermove", move)
      view.removeEventListener("pointerup", up)
      view.removeEventListener("wheel", onWheel)
      view.removeEventListener("keydown", onKeyDown)
      view.removeEventListener("keyup", onKeyUp)
      view.removeEventListener("blur", onBlur)
      window.removeEventListener("blur", onBlur)
    }
    // A new game gets a new forwarder: nothing held in the last one carries over
  }, [controller, controller.state.value.id])

  return (
    <div class="remote-play-view" ref={viewRef} tabIndex={0} aria-label="The game playing on the host">
      <canvas ref={canvasRef} width={config?.width ?? 960} height={config?.height ?? 540} />
      {live && mouse && (
        <div class="viewport-tools">
          <MouseCaptureControl capture={mouse} />
        </div>
      )}
    </div>
  )
}

export function RemotePlayPanel() {
  const { store, remotePlay } = useApp()
  const state = remotePlay.state.value
  const settings = remotePlay.settings.value
  const availability = remotePlay.availability.value
  const active = remotePlay.active.value
  const muted = remotePlay.muted.value
  const codec = RemotePlayCodecs.find((c) => c.value === settings.codec)
  const size = RemotePlaySizes.find((s) => s.width === settings.width)

  if (!availability.available && !active) {
    return (
      <div class="remote-play">
        <p class="remote-play-note">
          {availability.reason ?? "Remote Play shows a game playing on a remote host. For a local project, use ▶ Play."}
        </p>
      </div>
    )
  }
  return (
    <div class="remote-play">
      <div class="remote-play-bar">
        {active ? (
          <button onClick={() => void remotePlay.stop()}>⏹ Stop</button>
        ) : (
          <button onClick={() => void remotePlay.start()} disabled={store.hostReadOnly.value || !store.scene.value}>
            ▶ Play on the host
          </button>
        )}
        <label>
          Codec{" "}
          <select
            value={settings.codec}
            disabled={active}
            onChange={(e) => remotePlay.choose({ codec: e.currentTarget.value as RemotePlayCodec })}
          >
            {RemotePlayCodecs.map((c) => (
              <option value={c.value}>{c.label}</option>
            ))}
          </select>
        </label>
        <label>
          Size{" "}
          <select
            value={String(settings.width)}
            disabled={active}
            onChange={(e) => {
              const chosen = RemotePlaySizes.find((s) => String(s.width) === e.currentTarget.value)
              if (chosen) remotePlay.choose({ width: chosen.width, height: chosen.height })
            }}
          >
            {RemotePlaySizes.map((s) => (
              <option value={String(s.width)}>
                {s.width}x{s.height}
              </option>
            ))}
          </select>
        </label>
        <label>
          Bit rate{" "}
          <select
            value={String(settings.bitrateKbps)}
            disabled={active}
            onChange={(e) => remotePlay.choose({ bitrateKbps: Number(e.currentTarget.value) })}
          >
            {RemotePlayBitrates.map((b) => (
              <option value={String(b)}>{b / 1000} Mbit/s</option>
            ))}
          </select>
        </label>
        <button class="secondary" aria-pressed={muted} onClick={() => remotePlay.setMuted(!muted)}>
          {muted ? "Unmute" : "Mute"}
        </button>
        <span class={state.status === "failed" ? "play-status warning" : "play-status"} role="status">
          {remotePlay.text.value}
          {state.status === "playing" && state.renderer ? ` (${state.renderer} renderer)` : ""}
        </span>
      </div>
      <p class="remote-play-note">
        {codec?.cost} {size ? `${size.width}x${size.height} takes ${size.cost}.` : ""}
        {state.note ? ` ${state.note}` : ""}
      </p>
      {active && <RemoteGameView controller={remotePlay} />}
    </div>
  )
}
