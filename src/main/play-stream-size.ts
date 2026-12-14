// What a local game is streamed as (play-session.ts, play-stream-reader.ts): the size of the screen the editor is on,
// in device pixels, so Play Fullscreen is sharp and the viewport panel shows it scaled down. The engine fixes the
// stream's size when the game starts. Pure, so it is unit tested.
import type { StreamRequest } from "./host-launcher"

/** The screen the editor window is on, as Electron's Display gives it */
export interface StreamDisplay {
  /** In CSS pixels (Display.size) */
  width: number
  height: number
  scaleFactor: number
}

/** The engine's limits for --stream-size */
export const MaxStreamSide = 4096
const MinStreamSide = 16
/** The engine's limits for --stream-bitrate, in kbit/s */
const MinStreamKbps = 4000
const MaxStreamKbps = 50000
/** The engine's highest --stream-fps */
export const StreamFps = 60
/** Bits per pixel and frame: H.264 at about 0.1 looks clean for game footage at these sizes */
const BitsPerPixel = 0.1

/**
 * The stream for a game on this display. Windows encodes on the GPU (Media Foundation), so the screen's own size is
 * kept up to the engine's limit; elsewhere the encoder is software (OpenH264), so the picture fits 1920x1080.
 */
export function playStreamRequest(display: StreamDisplay, platform: NodeJS.Platform): StreamRequest {
  const scale = Number.isFinite(display.scaleFactor) && display.scaleFactor > 0 ? display.scaleFactor : 1
  let width = Math.max(MinStreamSide, Math.round(display.width * scale))
  let height = Math.max(MinStreamSide, Math.round(display.height * scale))
  const [capWidth, capHeight] = platform === "win32" ? [MaxStreamSide, MaxStreamSide] : [1920, 1080]
  const fit = Math.min(1, capWidth / Math.max(width, height), capHeight / Math.min(width, height))
  width = Math.max(MinStreamSide, Math.floor((width * fit) / 2) * 2)
  height = Math.max(MinStreamSide, Math.floor((height * fit) / 2) * 2)
  const kbps = Math.round((width * height * StreamFps * BitsPerPixel) / 1000)
  return {
    codec: "h264",
    width,
    height,
    fps: StreamFps,
    bitrateKbps: Math.min(MaxStreamKbps, Math.max(MinStreamKbps, kbps)),
  }
}
