// Play Fullscreen's side of the window: BrowserWindow.setFullScreen, asked for by the page (window.windowFullscreen),
// which shows the game view over the whole page meanwhile (renderer/play-fullscreen.ts). The page's requestFullscreen
// isn't used: main.ts refuses every permission. What the window was before is remembered here and given back when the
// page asks, when the page reloads or its process ends; a window that leaves fullscreen by itself (the OS, a menu) is
// told to the page, so the two stay in step. No Electron at runtime, so it is unit tested with a fake window.
//
// Only a window that isn't fullscreen yet is made so. On Windows and Linux the editor has Electron's default menu, whose
// bar Electron hides in fullscreen and shows again after; asking twice would make it forget that the bar was shown.
import type { IpcMain } from "electron"
import { Channels } from "../shared/api"
import { handleResult, type EditorPage } from "./ipc"

/** The parts of a BrowserWindow this uses */
export interface FullscreenWindow {
  isFullScreen(): boolean
  setFullScreen(fullscreen: boolean): void
  on(event: "leave-full-screen", listener: () => void): unknown
  readonly webContents: { on(event: "render-process-gone", listener: () => void): unknown }
}

export class PlayFullscreen {
  /** Set while Play Fullscreen holds the window: whether it was fullscreen before */
  private held: { was: boolean } | null = null
  /** This class's own leaves whose leave-full-screen hasn't arrived (macOS animates it: it comes later) */
  private leaving = 0

  constructor(
    private readonly getWindow: () => FullscreenWindow | null,
    /** The window left fullscreen by itself while it was held */
    private readonly left: () => void
  ) {}

  /** true: fullscreen, remembering what the window was; false: back to that */
  set(fullscreen: boolean): void {
    if (!fullscreen) return this.restore()
    const window = this.getWindow()
    if (!window) throw new Error("There is no editor window")
    if (this.held) return
    // A window still on its way out of the last one says it is fullscreen: it isn't going to be
    const was = this.leaving === 0 && window.isFullScreen()
    this.held = { was }
    if (!was) window.setFullScreen(true)
  }

  /** Gives the window back what it was before; nothing when it isn't held */
  restore(): void {
    const held = this.held
    this.held = null
    const window = this.getWindow()
    if (!held || held.was || !window) return
    this.leaving++ // before the call: Windows emits the event inside it
    window.setFullScreen(false)
  }

  /** Follows a new window */
  watch(window: FullscreenWindow): void {
    this.held = null
    this.leaving = 0
    window.on("leave-full-screen", () => {
      if (this.leaving > 0) {
        this.leaving--
        return
      }
      if (!this.held) return
      this.held = null
      this.left()
    })
    // A page that crashed can't ask for the window back
    window.webContents.on("render-process-gone", () => this.restore())
  }
}

export function registerPlayFullscreenIpc(ipc: IpcMain, deps: { page: EditorPage; fullscreen: PlayFullscreen }): void {
  handleResult(ipc, Channels.windowSetFullscreen, deps.page, (fullscreen) => {
    if (typeof fullscreen !== "boolean") throw new Error("setFullscreen takes a boolean")
    deps.fullscreen.set(fullscreen)
  })
}
