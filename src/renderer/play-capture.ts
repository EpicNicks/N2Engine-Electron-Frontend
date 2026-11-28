// Capturing the mouse for a running game, so a mouse-look game can turn without the pointer leaving the view or stopping
// at the screen's edge. The view locks the pointer (Pointer Lock) when the user asks, and what the mouse moves from then
// on is added to a position with no edge, sent with SendInput as any pointer position is: the engine takes positions and
// makes the mouse delta from the one before. No DOM: the lock and its events are the view's (play-capture-view.tsx), so
// this is unit tested in Node.
//
//  - Capture is asked for (the Capture mouse button); a click in the view never takes the mouse by itself.
//  - It starts where the game's pointer already is, so starting it turns nothing.
//  - It ends on Escape, when the game goes and when the view loses focus, and every key and button then comes up.
//  - An Escape that releases the mouse is the editor's: the game doesn't see it.
//  - Movement while the game is paused is dropped: resuming, or stepping, doesn't turn by all of it at once.
//  - After a capture the game's pointer stays where the capture left it until a button is pressed in the view (hovering
//    isn't sent), since any position of the real cursor is one large delta back, which a mouse-look game sees as the
//    camera swinging round. Capturing again before such a press carries on with no jump.
//
// The position grows for as long as the user keeps turning one way. The host takes any finite number up to 1e9 and keeps
// it as a float, which still holds whole pixels up to about 16 million; the deltas are differences of the positions it
// holds, so rounding does not add up. A new game starts over.
import { signal } from "@preact/signals-core"
import { InputForwarder, buttonHeld } from "./play-input"

export type CaptureStatus = "off" | "pending" | "captured"

export const CaptureRefusedMessage =
  "The mouse couldn't be captured (just after Esc it is refused for about a second): try again"

export interface Point {
  x: number
  y: number
}

/** What is read of a pointer event over the game view */
export interface PlayPointerEvent {
  /** The button that changed; -1 for a move that changed none */
  button: number
  /** MouseEvent.buttons: what is held now */
  buttons: number
  clientX: number
  clientY: number
  movementX: number
  movementY: number
}

export interface MouseCaptureDeps {
  input: Pick<InputForwarder, "pointer" | "pointerAt" | "mouseButton" | "releaseAll" | "holds">
  /** Asks to lock the pointer to the game view; a refusal may reject (and fires pointerlockerror) */
  lock(): Promise<void> | void
  /** Lets the pointer go, if the game view has it */
  unlock(): void
  live(): boolean
  paused(): boolean
  /** A pointer event's position in frame pixels */
  framePixel(e: PlayPointerEvent): Point
  /** A movement (MouseEvent.movementX and movementY) in frame pixels */
  frameDelta(movement: Point): Point
  /** The middle of the frame: where a capture starts when the game was never sent a position */
  frameCenter(): Point
}

export class MouseCapture {
  /** off, asked for (the answer is on its way), or the pointer is locked to the view */
  readonly status = signal<CaptureStatus>("off")
  /** Why the last request didn't capture the mouse; null otherwise */
  readonly refusal = signal<string | null>(null)

  /** The position the captured movement adds to */
  private position: Point = { x: 0, y: 0 }
  /** This capture moved the game's pointer */
  private moved = false
  /** The game's pointer is where a capture left it: hovering isn't sent until a button is pressed */
  private parked = false

  constructor(private readonly deps: MouseCaptureDeps) {}

  get captured(): boolean {
    return this.status.peek() === "captured"
  }

  /** The user asked to capture the mouse (a click or a key on the control, which the browser requires) */
  request(): void {
    if (!this.deps.live() || this.status.peek() !== "off") return
    this.refusal.value = null
    this.status.value = "pending"
    try {
      const asked = this.deps.lock()
      if (asked) asked.then(undefined, () => this.refused())
    } catch {
      this.refused()
    }
  }

  /** pointerlockchange: whether the game view has the pointer now */
  lockChanged(locked: boolean): void {
    const status = this.status.peek()
    if (!locked) {
      // The browser let it go (Escape, the window deactivating). While pending it is the answer to an earlier unlock
      if (status === "captured") this.ended()
      return
    }
    if (status === "off") return this.deps.unlock() // granted after it stopped being wanted
    if (status === "captured") return
    this.position = this.deps.input.pointerAt ?? this.deps.frameCenter()
    this.moved = false
    this.refusal.value = null
    this.status.value = "captured"
  }

  /** The lock was refused (pointerlockerror, or the request rejected) */
  refused(): void {
    if (this.status.peek() !== "pending") return
    this.status.value = "off"
    this.refusal.value = CaptureRefusedMessage
  }

  /** The editor ends the capture, or the request for it: the view lost focus, or the control was used */
  release(): void {
    const status = this.status.peek()
    if (status === "off") return
    // Off before unlocking: the pointerlockchange that follows has nothing left to end
    if (status === "captured") this.ended()
    else this.status.value = "off"
    this.deps.unlock()
  }

  /** The game is gone, or another one starts: nothing is sent, and nothing of the last capture is kept */
  reset(): void {
    this.status.value = "off"
    this.refusal.value = null
    this.moved = false
    this.parked = false
    this.deps.unlock()
  }

  /**
   * A key went down in the game view: true when it is the capture's, not the game's. Escape releases the mouse (the
   * browser normally does that itself and keeps the key; this is for when the page gets it), and an Escape held on after
   * releasing it repeats into the page, which must not press it in the game.
   */
  takesKey(code: string, repeat: boolean): boolean {
    if (code !== "Escape") return false
    if (this.status.peek() !== "off") {
      this.release()
      return true
    }
    return repeat && !this.deps.input.holds(code)
  }

  /** A pointer event over the game view: the position, or while captured the movement, and the button */
  pointer(kind: "down" | "up" | "move", e: PlayPointerEvent): void {
    // A button pressed or released while another is held comes as a move
    const down = kind !== "move" ? kind === "down" : e.button >= 0 ? buttonHeld(e.button, e.buttons) : null
    if (this.captured) {
      if (kind === "move") this.move(e.movementX, e.movementY)
    } else if (!this.parked || down === true) {
      this.parked = false
      const pixel = this.deps.framePixel(e)
      this.deps.input.pointer(pixel.x, pixel.y)
    }
    if (down !== null) this.deps.input.mouseButton(e.button, down)
  }

  private move(movementX: number, movementY: number): void {
    if (this.deps.paused()) return
    const delta = this.deps.frameDelta({ x: movementX, y: movementY })
    if (!Number.isFinite(delta.x) || !Number.isFinite(delta.y) || (delta.x === 0 && delta.y === 0)) return
    this.position = { x: this.position.x + delta.x, y: this.position.y + delta.y }
    this.moved = true
    this.deps.input.pointer(this.position.x, this.position.y)
  }

  private ended(): void {
    this.status.value = "off"
    if (this.moved) this.parked = true
    this.moved = false
    this.deps.input.releaseAll()
  }
}
