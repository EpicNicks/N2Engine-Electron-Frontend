// Shows the engine's frames on the viewport's canvas, on demand: a RenderFrameIfChanged (protocol 1.7.0) when the view
// may have changed (FrameScheduler, viewport-frames.ts; nothing is polled at a fixed rate), and the engine's viewport
// kept at the container's size in device pixels. The canvas shows each frame 1:1: its drawing buffer is the frame's
// size and its CSS size is that divided by devicePixelRatio. It is positioned absolutely, so its size never feeds
// back into the layout; while a resize is pending, a stale frame is shown unscaled (cropped or bordered) rather than
// stretched. Frames arrive as RGBA, top row first (engine #69), and are drawn as they are.
//
// A game that streams (local-play-stream.ts) is not asked for frames: showStream(true) stops the requests, and its
// decoded pictures are drawn as they come (drawStreamPicture), at the stream's size, scaled to fit the view with the
// stream's aspect ratio (letterboxed). The engine's viewport isn't resized meanwhile: the stream's size is fixed.
import type { FrameUpdateResponse } from "../protocol/protocol.generated"
import type { EngineApi, PlayApi } from "../shared/api"
import type { ClientStats } from "./client-stats"
import { FrameRetryPolicy, FrameScheduler } from "./viewport-frames"
import { PixelSize, cssSizeForPixels, viewportPixelSize } from "./viewport-size"

/** After the container stops changing size for this long, the new size is sent (on the next animation frame) */
const ViewportSettleMilliseconds = 100

/**
 * Where frames come from: the editor host's view (on demand, RenderFrameIfChanged) or the game (RenderFrame, asked for
 * again as soon as one is shown, at the display's rate). The viewport's size is sent to whichever is shown.
 */
export interface FrameTarget {
  /** "game": the picture is the running game's, not the editor camera's (the gizmo, the picking and the camera don't apply) */
  kind: "edit" | "game"
  isConnected(): boolean
  /** The frame if it changed since sinceRevision (a game's always has) */
  request(sinceRevision: number): Promise<FrameUpdateResponse>
  setViewportSize(width: number, height: number): Promise<void>
}

/** The editor host's view: a frame only when it changed (protocol 1.7.0) */
export function editTarget(engine: Pick<EngineApi, "isConnected" | "renderFrameIfChanged" | "setViewportSize">): FrameTarget {
  return {
    kind: "edit",
    isConnected: () => engine.isConnected(),
    request: (since) => engine.renderFrameIfChanged(since),
    setViewportSize: (width, height) => engine.setViewportSize(width, height),
  }
}

/** The running game's picture, every time it is asked for (RenderFrame never says "not modified") */
export function gameTarget(play: Pick<PlayApi, "state" | "renderFrame" | "setViewportSize">): FrameTarget {
  let revision = 0
  return {
    kind: "game",
    isConnected: () => {
      const status = play.state().status
      return status === "playing" || status === "paused"
    },
    request: async () => {
      const frame = await play.renderFrame()
      return { revision: ++revision, modified: true, ...frame }
    },
    setViewportSize: (width, height) => play.setViewportSize(width, height),
  }
}

export interface ViewportHooks {
  /** Client-side observations only; no additional frame requests. */
  stats?: ClientStats
  /** An editor frame was presented: its size is the one the picture (and so the gizmo's maths) has */
  onFrame?(size: PixelSize): void
  /** A game frame was presented (its size is the viewport's, which the game's input is in) */
  onGameFrame?(size: PixelSize): void
  /** The canvas was moved, resized or given a new frame size: an overlay on top of it follows */
  onLayout?(): void
  /**
   * The size the editor host's viewport has been told (null: none, or the request failed): the host renders and picks at it
   * from then on, while the picture on screen may still be a frame of the size before (until the next frame arrives)
   */
  onHostSize?(size: PixelSize | null): void
}

export class ViewportRenderer {
  private readonly context: CanvasRenderingContext2D
  private readonly scheduler: FrameScheduler
  private sentSize: PixelSize | null = null
  private settleTimer: number | null = null
  private readonly resizeObserver: ResizeObserver
  private disposed = false
  /** A game's frame that fails is asked for again a few times before the picture is given up on */
  private readonly retry = new FrameRetryPolicy()
  private retryTimer: number | null = null
  /** A streamed game's pictures are drawn (drawStreamPicture) instead of frames being asked for */
  private streamed = false

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly container: HTMLElement,
    private target: FrameTarget,
    private readonly onError: (e: unknown) => void,
    private readonly hooks: ViewportHooks = {}
  ) {
    this.context = canvas.getContext("2d")!
    this.scheduler = new FrameScheduler({
      request: async (since) => {
        const target = this.target
        const measurement = this.hooks.stats?.beginFrameRequest(target.kind)
        const frame = await target.request(since)
        if (measurement) this.hooks.stats?.frameReceived(measurement, frame.pixels.byteLength)
        return frame
      },
      present: (frame) => {
        // A frame asked for just before the stream took over: the stream's pictures are what is shown now
        if (this.streamed) return
        if (this.canvas.width !== frame.width || this.canvas.height !== frame.height) {
          this.canvas.width = frame.width
          this.canvas.height = frame.height
          this.layoutCanvas()
        }
        // A view of the received pixels, not a copy (they arrive in a plain ArrayBuffer, never a shared one)
        const { buffer, byteOffset, byteLength } = frame.pixels
        const pixels = new Uint8ClampedArray(buffer as ArrayBuffer, byteOffset, byteLength)
        this.context.putImageData(new ImageData(pixels, frame.width, frame.height), 0, 0)
        this.hooks.stats?.framePresented(this.target.kind)
        this.retry.succeeded()
        if (this.target.kind === "game") {
          this.hooks.onGameFrame?.({ width: frame.width, height: frame.height })
          // A game changes every frame: the next one is asked for as soon as this one is shown
          this.scheduler.invalidate()
        } else {
          this.hooks.onFrame?.({ width: frame.width, height: frame.height })
        }
      },
      schedule: (callback) => {
        const request = requestAnimationFrame(callback)
        return () => cancelAnimationFrame(request)
      },
      onError: (e) => {
        // The scheduler stopped. A game that still runs loses a frame now and then (a busy child, a slow poll): ask again
        if (this.target.kind === "game" && this.target.isConnected() && this.retry.failed()) {
          this.clearRetry()
          this.retryTimer = window.setTimeout(() => {
            this.retryTimer = null
            if (!this.disposed && this.target.kind === "game" && this.target.isConnected()) this.start()
          }, 200)
          return
        }
        this.onError(e)
      },
      isConnected: () => this.target.isConnected(),
    })
    this.resizeObserver = new ResizeObserver(() => {
      this.layoutCanvas()
      this.scheduleSync()
    })
    this.resizeObserver.observe(container)
    this.layoutCanvas()
    this.watchDevicePixelRatio()
  }

  /** Starts showing frames (once connected): sends the size first, so the first frame is already the right size */
  start(): void {
    if (this.scheduler.isRunning || this.disposed || this.streamed) return
    this.syncSize(true)
    this.hooks.stats?.viewportStarted(this.target.kind)
    this.scheduler.start()
  }

  private clearRetry(): void {
    if (this.retryTimer !== null) window.clearTimeout(this.retryTimer)
    this.retryTimer = null
  }

  stop(): void {
    this.clearRetry()
    this.scheduler.stop()
    this.hooks.stats?.viewportStopped()
    this.setSentSize(null)
  }

  private setSentSize(size: PixelSize | null): void {
    this.sentSize = size
    // Only the editor host's size is what picking maps to (a game's viewport is its own)
    if (this.target.kind === "edit") this.hooks.onHostSize?.(size)
  }

  /**
   * Shows frames from another source (the game, or the editor view again). Whatever is on screen stays until the first
   * frame of the new source arrives; the size is sent to it first.
   */
  setTarget(target: FrameTarget): void {
    if (target === this.target) return
    this.stop()
    this.target = target
    // Whatever stopped the scheduler before (a failed frame of the game that just ended, a host that wasn't there), the
    // new source is shown as soon as it can be asked: the editor view comes back when the game ends
    this.retry.succeeded()
    if (target.isConnected()) this.start()
  }

  /**
   * A streamed game's pictures (true) instead of frames asked for, or frames again (false). Whatever is on screen stays
   * until the first picture or frame of the other source.
   */
  showStream(streamed: boolean): void {
    if (streamed === this.streamed || this.disposed) return
    this.streamed = streamed
    if (streamed) {
      this.stop()
      this.layoutCanvas()
      return
    }
    this.layoutCanvas()
    this.retry.succeeded()
    if (this.target.isConnected()) this.start()
  }

  /** Draws one decoded picture of a streamed game (a VideoFrame); nothing unless showStream(true) */
  drawStreamPicture(picture: CanvasImageSource & { displayWidth: number; displayHeight: number }): void {
    if (!this.streamed || this.disposed) return
    const width = picture.displayWidth
    const height = picture.displayHeight
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width
      this.canvas.height = height
      this.layoutCanvas()
    }
    this.context.drawImage(picture, 0, 0, width, height)
    this.hooks.stats?.framePresented("game")
    this.hooks.onGameFrame?.({ width, height })
  }

  get targetKind(): FrameTarget["kind"] {
    return this.target.kind
  }

  /** The view may have changed (the camera moved, the selected object did): ask for a frame */
  invalidate(): void {
    this.scheduler.invalidate()
  }

  /** The scheduler's frame requests so far (a test of idle cost reads it) */
  get requests(): number {
    return this.scheduler.requests
  }

  dispose(): void {
    this.stop()
    this.disposed = true
    this.resizeObserver.disconnect()
    if (this.settleTimer !== null) window.clearTimeout(this.settleTimer)
  }

  /** The canvas's size and place for what it shows: frames 1:1, a stream's pictures scaled to fit */
  private layoutCanvas(): void {
    if (this.streamed) this.fitCanvasToContainer()
    else this.showCanvasAtDevicePixels()
  }

  /** Sizes and centres the canvas to fit the container, keeping its aspect ratio (a stream's fixed-size pictures) */
  private fitCanvasToContainer(): void {
    const container = this.container.getBoundingClientRect()
    const scale = Math.min(container.width / Math.max(1, this.canvas.width), container.height / Math.max(1, this.canvas.height))
    const width = this.canvas.width * scale
    const height = this.canvas.height * scale
    this.canvas.style.width = `${width}px`
    this.canvas.style.height = `${height}px`
    this.canvas.style.left = `${(container.width - width) / 2}px`
    this.canvas.style.top = `${(container.height - height) / 2}px`
    this.hooks.onLayout?.()
  }

  /** Sizes and centres the canvas so one frame pixel is one device pixel */
  private showCanvasAtDevicePixels(): void {
    const ratio = window.devicePixelRatio || 1
    const css = cssSizeForPixels({ width: this.canvas.width, height: this.canvas.height }, ratio)
    const container = this.container.getBoundingClientRect()
    this.canvas.style.width = `${css.width}px`
    this.canvas.style.height = `${css.height}px`
    // Offsets rounded to whole device pixels, so the frame isn't resampled by a half-pixel shift
    this.canvas.style.left = `${Math.round(((container.width - css.width) / 2) * ratio) / ratio}px`
    this.canvas.style.top = `${Math.round(((container.height - css.height) / 2) * ratio) / ratio}px`
    this.hooks.onLayout?.()
  }

  /** Sends the container's device-pixel size to the engine, if it changed (or always, when forced) */
  private syncSize(force: boolean = false): void {
    // A stream's size is fixed when the game starts
    if (this.streamed) return
    if (!this.target.isConnected()) {
      this.setSentSize(null)
      return
    }
    const rect = this.container.getBoundingClientRect()
    const size = viewportPixelSize(rect.width, rect.height, window.devicePixelRatio)
    if (!size) return // hidden
    if (!force && this.sentSize?.width === size.width && this.sentSize?.height === size.height) return

    this.setSentSize(size)
    const target = this.target
    target.setViewportSize(size.width, size.height).then(
      () => {
        // The host's frame changed with its size (it says so in an event too; this needn't wait for the poll)
        if (this.target === target) this.scheduler.invalidate()
      },
      (e) => {
        console.error("Failed to set viewport size:", e)
        this.setSentSize(null)
      }
    )
  }

  private scheduleSync(): void {
    if (this.settleTimer !== null) window.clearTimeout(this.settleTimer)
    this.settleTimer = window.setTimeout(() => {
      this.settleTimer = null
      requestAnimationFrame(() => this.syncSize())
    }, ViewportSettleMilliseconds)
  }

  /** devicePixelRatio changes when the window moves to a monitor with another scale, or the page zoom changes */
  private watchDevicePixelRatio(): void {
    if (this.disposed) return
    matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`).addEventListener(
      "change",
      () => {
        this.layoutCanvas()
        this.scheduleSync()
        this.watchDevicePixelRatio()
      },
      { once: true }
    )
  }
}
