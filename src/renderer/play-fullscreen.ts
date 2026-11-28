// Play Fullscreen (issue #86): the running game's view over the whole window, which is made fullscreen
// (main/play-fullscreen.ts). It is the editor's own game view, not the native player, so unsaved edits, pause, step, the
// console and input forwarding are what they are in the panel; the viewport panel only restyles itself (nothing is
// mounted again). This holds whether the view covers the window, and keeps that in step with the game and the window.
// No DOM: it is given the page's APIs or fakes, so it is unit tested in Node.
import { effect, signal, untracked } from "@preact/signals-core"
import type { WindowFullscreenApi } from "../shared/api"
import { ActionHandler, KeyPress, chordMatches, keymap } from "./keymap"
import type { PlayController } from "./play-controller"

/** F11: into fullscreen and out of it, while a game runs */
export const ToggleFullscreenAction = "play.fullscreen"
/** Ctrl+Esc: out of it only (plain Esc is the game's) */
export const LeaveFullscreenAction = "play.leaveFullscreen"

export interface PlayFullscreenDeps {
  window: WindowFullscreenApi
  play: Pick<PlayController, "live" | "active" | "canPlay" | "start">
  /** Brings the Viewport panel to the front */
  showViewport(): void
  onError(what: string, error: unknown): void
}

export class PlayFullscreen {
  /** The game view covers the window */
  readonly active = signal(false)
  /** A game is starting that goes fullscreen once it is live */
  private waiting = false
  private readonly stopFollowing: () => void

  constructor(private readonly deps: PlayFullscreenDeps) {
    // The window left by itself: the page follows (the main process has let go of it already)
    deps.window.onLeft(() => {
      this.active.value = false
    })
    this.stopFollowing = effect(() => {
      const live = deps.play.live.value
      const running = deps.play.active.value
      untracked(() => {
        if (!live) {
          // The game stopped, crashed or couldn't start
          this.leave()
          if (!running) this.waiting = false
        } else if (this.waiting) {
          this.waiting = false
          void this.enter()
        }
      })
    })
  }

  /** The Play Fullscreen button: the running game over the window, or a new one as soon as it is live */
  async playFullscreen(): Promise<void> {
    if (this.deps.play.live.peek()) return this.enter()
    if (!this.deps.play.canPlay.peek()) return
    this.waiting = true
    try {
      await this.deps.play.start()
    } finally {
      // Not started (a question before it was answered with no, or it failed): nothing to wait for
      if (!this.deps.play.active.peek()) this.waiting = false
    }
  }

  /** The toggle key: false when no game runs, and the key is then not taken */
  toggle(): boolean {
    if (this.active.peek()) this.leave()
    else if (this.deps.play.live.peek()) void this.enter()
    else if (this.deps.play.active.peek()) this.waiting = !this.waiting
    else return false
    return true
  }

  /** Back to the panel, and the window to what it was; nothing when the view doesn't cover it */
  leave(): void {
    if (!this.active.peek()) return
    this.active.value = false
    this.deps.window.set(false).catch((e) => this.deps.onError("Failed to leave fullscreen", e))
  }

  /**
   * Whether a key press over a live game is Play Fullscreen's: the game doesn't get it, the keymap does. The leave
   * chord is only while there is something to leave (else it leaves the game view, as before), and its repeats too.
   */
  claims(e: KeyPress & { repeat: boolean }): boolean {
    const is = (id: string): boolean => keymap.chordsOf(id).some((chord) => chordMatches(chord, e))
    return is(ToggleFullscreenAction) || (is(LeaveFullscreenAction) && (this.active.peek() || e.repeat))
  }

  /** What runs the two actions (editor.tsx registers them); a held key acts once */
  keymapHandlers(): Record<string, ActionHandler> {
    return {
      [ToggleFullscreenAction]: (e) => (e.repeat ? this.deps.play.active.peek() : this.toggle()),
      [LeaveFullscreenAction]: (e) => {
        if (e.repeat) return true
        if (!this.active.peek()) return false
        this.leave()
        return true
      },
    }
  }

  dispose(): void {
    this.stopFollowing()
  }

  private async enter(): Promise<void> {
    if (this.active.peek()) return
    this.deps.showViewport()
    this.active.value = true
    try {
      await this.deps.window.set(true)
    } catch (e) {
      this.active.value = false
      this.deps.onError("Failed to go fullscreen", e)
    }
  }
}

/**
 * The line shown over the fullscreen view: how to leave it (the current chords), and that the game is paused. Windows
 * takes Ctrl+Esc for its Start menu, so there only the toggle key is named.
 */
export function fullscreenHint(paused: boolean, userAgent: string): string {
  const toggle = keymap.formatted(ToggleFullscreenAction)[0]
  const leave = /Windows/i.test(userAgent) ? undefined : keymap.formatted(LeaveFullscreenAction)[0]
  const keys = [toggle, leave].filter((k) => k !== undefined).join(" or ")
  const how = keys === "" ? "Fullscreen" : `Press ${keys} to leave fullscreen`
  return paused ? `Game paused · ${how}` : how
}

/** The page's Play Fullscreen (index.tsx makes it); null where there is no window to make fullscreen (tests) */
export const playFullscreenModel = signal<PlayFullscreen | null>(null)
