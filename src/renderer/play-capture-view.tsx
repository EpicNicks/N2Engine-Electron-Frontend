// The DOM side of capturing the mouse (play-capture.ts, which has the rules): the Pointer Lock calls and events on the
// game view, and the control in the viewport's tools. Glue only.
import { MouseCapture, MouseCaptureDeps } from "./play-capture"
import { frameDeltaOf, framePixelOf } from "./viewport-size"

/**
 * A MouseCapture over the game view, whose frame is shown on `frame`. detach() releases the mouse (with every key and
 * button, so call it while the input can still be sent) and stops listening.
 */
export function attachMouseCapture(
  view: HTMLElement,
  frame: HTMLCanvasElement,
  deps: Pick<MouseCaptureDeps, "input" | "live" | "paused">
): { capture: MouseCapture; detach(): void } {
  const page = view.ownerDocument
  const hasLock = (): boolean => page.pointerLockElement === view
  const capture = new MouseCapture({
    ...deps,
    lock: () => {
      // The keys are the game's while the view itself has focus, not the control that asked
      view.focus()
      return view.requestPointerLock()
    },
    unlock: () => {
      if (hasLock()) page.exitPointerLock()
    },
    framePixel: (e) => framePixelOf({ x: e.clientX, y: e.clientY }, frame.getBoundingClientRect(), frame),
    frameDelta: (movement) => frameDeltaOf(movement, frame.getBoundingClientRect(), frame),
    frameCenter: () => ({ x: frame.width / 2, y: frame.height / 2 }),
  })
  const onChange = (): void => capture.lockChanged(hasLock())
  const onError = (): void => capture.refused()
  const onBlur = (): void => capture.release()
  page.addEventListener("pointerlockchange", onChange)
  page.addEventListener("pointerlockerror", onError)
  view.addEventListener("blur", onBlur)
  return {
    capture,
    detach: () => {
      capture.release()
      page.removeEventListener("pointerlockchange", onChange)
      page.removeEventListener("pointerlockerror", onError)
      view.removeEventListener("blur", onBlur)
    },
  }
}

export function MouseCaptureControl({ capture }: { capture: MouseCapture }) {
  const captured = capture.status.value === "captured"
  const refusal = capture.refusal.value
  return (
    <>
      <button
        class={captured ? "secondary viewport-capture captured" : "secondary viewport-capture"}
        title={
          "Lock and hide the cursor, so moving the mouse reaches the game with no edge to stop it (mouse look). " +
          "Esc releases it. The game's pointer then stays put until you click in the view."
        }
        onClick={() => (captured ? capture.release() : capture.request())}
      >
        {captured ? "Mouse captured (Esc releases)" : "Capture mouse"}
      </button>
      {refusal && (
        <span class="viewport-help" role="status">
          {refusal}
        </span>
      )}
    </>
  )
}
