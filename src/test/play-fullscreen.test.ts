// Play Fullscreen (issue #86): the window's side (main/play-fullscreen.ts) over a fake window, and the page's
// (renderer/play-fullscreen.ts) over a real PlayController with a fake play API.
import { test, describe, afterEach } from "node:test"
import * as assert from "node:assert/strict"
import type { IpcMain } from "electron"
import { PlayFullscreen as WindowSide, registerPlayFullscreenIpc } from "../main/play-fullscreen"
import { PlayFullscreen, fullscreenHint } from "../renderer/play-fullscreen"
import { PlayController, PlayControllerApi } from "../renderer/play-controller"
import { keymap } from "../renderer/keymap"
import { Channels, GameEndedMessage, InitialPlayState, IpcResult, PlayState } from "../shared/api"

const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

// ==================== The window ====================

class FakeWindow {
  fullscreen = false
  calls: boolean[] = []
  /** false: leave-full-screen comes later (macOS animates it), when finishLeaving is called */
  synchronous = true
  private readonly listeners = new Map<string, () => void>()
  readonly webContents = { on: (event: string, listener: () => void) => this.listeners.set(event, listener) }
  on(event: string, listener: () => void): void {
    this.listeners.set(event, listener)
  }
  emit(event: "leave-full-screen" | "render-process-gone"): void {
    this.listeners.get(event)!()
  }
  isFullScreen(): boolean {
    return this.fullscreen
  }
  setFullScreen(fullscreen: boolean): void {
    this.calls.push(fullscreen)
    if (fullscreen) this.fullscreen = true
    else if (this.synchronous) this.finishLeaving()
  }
  finishLeaving(): void {
    this.fullscreen = false
    this.emit("leave-full-screen")
  }
}

function windowSetup() {
  const window = new FakeWindow()
  let left = 0
  const side = new WindowSide(() => window, () => left++)
  side.watch(window)
  return { window, side, left: () => left }
}

describe("Play Fullscreen's window", () => {
  test("a windowed editor goes fullscreen and back, without telling the page what it asked for", () => {
    const t = windowSetup()
    t.side.set(true)
    assert.equal(t.window.fullscreen, true)
    t.side.set(false)
    assert.equal(t.window.fullscreen, false)
    assert.deepEqual(t.window.calls, [true, false])
    assert.equal(t.left(), 0)
  })

  test("a window that was fullscreen already is left so, and isn't asked twice", () => {
    const t = windowSetup()
    t.window.fullscreen = true
    t.side.set(true)
    t.side.set(false)
    assert.equal(t.window.fullscreen, true)
    assert.deepEqual(t.window.calls, [])
  })

  test("asking twice keeps what the window was the first time; restoring when not held does nothing", () => {
    const t = windowSetup()
    t.side.restore()
    t.side.set(false)
    assert.deepEqual(t.window.calls, [])
    t.side.set(true)
    t.side.set(true)
    t.side.restore()
    t.side.restore()
    assert.deepEqual(t.window.calls, [true, false])
  })

  test("a window that leaves fullscreen by itself is told to the page once, and isn't touched again", () => {
    const t = windowSetup()
    t.side.set(true)
    t.window.finishLeaving() // the OS, or the menu
    assert.equal(t.left(), 1)
    t.side.set(false)
    assert.deepEqual(t.window.calls, [true])
    // Not held: the person's own fullscreen coming and going is none of the page's business
    t.window.fullscreen = true
    t.window.finishLeaving()
    assert.equal(t.left(), 1)
  })

  test("a late leave of our own (macOS) is not taken for the window's, nor the fullscreen it is leaving for the person's", () => {
    const t = windowSetup()
    t.window.synchronous = false
    t.side.set(true)
    t.side.set(false) // still fullscreen, on its way out
    t.side.set(true)
    assert.deepEqual(t.window.calls, [true, false, true])
    t.window.emit("leave-full-screen")
    assert.equal(t.left(), 0)
    t.side.set(false)
    assert.deepEqual(t.window.calls, [true, false, true, false], "the window was not fullscreen before")
  })

  test("a page whose process ends gives the window back", () => {
    const t = windowSetup()
    t.side.set(true)
    t.window.emit("render-process-gone")
    assert.equal(t.window.fullscreen, false)
    assert.equal(t.left(), 0)
  })

  test("without a window, going fullscreen is refused and leaving is nothing", () => {
    const side = new WindowSide(() => null, () => assert.fail("no window left"))
    assert.throws(() => side.set(true), /no editor window/)
    side.set(false)
  })

  test("over IPC: the editor page only, and a boolean only", async () => {
    type Handler = (event: unknown, ...args: unknown[]) => Promise<IpcResult<unknown>>
    const handlers = new Map<string, Handler>()
    const t = windowSetup()
    const mainFrame = { url: "file:///page.html" }
    const editor = { mainFrame }
    registerPlayFullscreenIpc({ handle: (c: string, h: Handler) => handlers.set(c, h) } as unknown as IpcMain, {
      page: { url: mainFrame.url, getEditor: () => editor as never },
      fullscreen: t.side,
    })
    const set = handlers.get(Channels.windowSetFullscreen)!
    const event = { sender: editor, senderFrame: mainFrame }
    assert.equal((await set({ sender: {}, senderFrame: mainFrame }, true)).ok, false)
    assert.equal((await set(event, "yes")).ok, false)
    assert.deepEqual(t.window.calls, [])
    assert.equal((await set(event, true)).ok, true)
    assert.equal((await set(event, false)).ok, true)
    assert.deepEqual(t.window.calls, [true, false])
  })
})

// ==================== The page ====================

const state = (status: PlayState["status"], extra: Partial<PlayState> = {}): PlayState => ({
  ...InitialPlayState,
  status,
  launch: 1,
  ...extra,
})

function pageSetup() {
  let current: PlayState = InitialPlayState
  let push: (next: PlayState) => void = () => {}
  const calls: string[] = []
  let onStart: () => void = () => push(state("starting"))
  let allowed = true
  const api: PlayControllerApi = {
    state: () => current,
    onStateChange: (listener) => {
      push = (next) => {
        current = next
        listener(next)
      }
    },
    start: async () => {
      calls.push("start")
      onStart()
    },
    stop: async () => push(state("stopped")),
    setPaused: async () => {},
    step: async () => {},
    refresh: async () => current,
    pollEvents: async () => ({ epoch: 1, nextSeq: 0, dropped: 0, events: [] }) as never,
  }
  let question: (() => Promise<boolean>) | null = null
  const play = new PlayController({
    api,
    beforeStart: () => question?.() ?? Promise.resolve(true),
    setPlayMode: () => {},
    canStart: () => allowed,
    addLog: () => {},
    note: () => {},
    onError: () => {},
    every: () => () => {},
    eventOptions: { timers: { setTimeout: () => 0, clearTimeout: () => {} } },
  })
  const window: boolean[] = []
  let windowLeft: () => void = () => {}
  let refuse: string | null = null
  const errors: string[] = []
  let shown = 0
  const fullscreen = new PlayFullscreen({
    play,
    window: {
      set: async (value) => {
        window.push(value)
        if (value && refuse) throw new Error(refuse)
      },
      onLeft: (listener) => (windowLeft = listener),
    },
    showViewport: () => shown++,
    onError: (what, e) => errors.push(`${what}: ${(e as Error).message}`),
  })
  return {
    play,
    fullscreen,
    window,
    calls,
    errors,
    shown: () => shown,
    push: (next: PlayState) => push(next),
    leaveWindow: () => windowLeft(),
    refuseWindow: (message: string) => (refuse = message),
    onStart: (run: () => void) => (onStart = run),
    ask: (answer: () => Promise<boolean>) => (question = answer),
    allow: (value: boolean) => (allowed = value),
  }
}

/** A key press as the keymap's handlers see it */
const key = (repeat = false): KeyboardEvent => ({ repeat }) as KeyboardEvent

describe("Play Fullscreen in the page", () => {
  afterEach(() => keymap.resetAll())

  test("the button starts a game and covers the window once it is live; stopping gives the window back", async () => {
    const t = pageSetup()
    await t.fullscreen.playFullscreen()
    assert.deepEqual(t.calls, ["start"])
    assert.equal(t.fullscreen.active.value, false, "not while it starts")
    assert.deepEqual(t.window, [])
    t.push(state("playing"))
    assert.equal(t.fullscreen.active.value, true)
    assert.equal(t.shown(), 1)
    assert.deepEqual(t.window, [true])
    // Pause and Step are the game still running
    t.push(state("paused"))
    t.push(state("playing"))
    assert.equal(t.fullscreen.active.value, true)
    await t.play.stop()
    assert.equal(t.fullscreen.active.value, false)
    assert.deepEqual(t.window, [true, false])
  })

  for (const [what, end] of [
    ["crashes", state("exited", { message: "exit code 3" })],
    ["quits", state("exited", { message: GameEndedMessage })],
    ["fails", state("failed", { message: "no host" })],
  ] as const) {
    test(`a game that ${what} gives the window back`, async () => {
      const t = pageSetup()
      await t.fullscreen.playFullscreen()
      t.push(state("playing"))
      t.push(end)
      assert.equal(t.fullscreen.active.value, false)
      assert.deepEqual(t.window, [true, false])
    })
  }

  test("a game that couldn't start never touches the window, and the next plain Play stays in the panel", async () => {
    const t = pageSetup()
    await t.fullscreen.playFullscreen()
    t.push(state("failed", { message: "the snapshot was refused" }))
    await t.play.start()
    t.push(state("playing", { launch: 2 }))
    assert.equal(t.fullscreen.active.value, false)
    assert.deepEqual(t.window, [])
  })

  test("a question before the start answered with no leaves nothing waiting", async () => {
    const t = pageSetup()
    t.ask(async () => false)
    await t.fullscreen.playFullscreen()
    assert.deepEqual(t.calls, [])
    t.ask(async () => true)
    await t.play.start()
    t.push(state("playing"))
    assert.equal(t.fullscreen.active.value, false)
  })

  test("nothing is started where Play is not possible", async () => {
    const t = pageSetup()
    t.allow(false)
    await t.fullscreen.playFullscreen()
    assert.deepEqual(t.calls, [])
  })

  test("a running game is covered at once, and toggled", async () => {
    const t = pageSetup()
    t.push(state("playing"))
    await t.fullscreen.playFullscreen()
    assert.deepEqual(t.calls, [])
    assert.deepEqual(t.window, [true])
    assert.equal(t.fullscreen.toggle(), true)
    assert.equal(t.fullscreen.active.value, false)
    assert.equal(t.fullscreen.toggle(), true)
    assert.equal(t.fullscreen.active.value, true)
    assert.deepEqual(t.window, [true, false, true])
  })

  test("the toggle key is not taken without a game; while one starts it decides how it will show", () => {
    const t = pageSetup()
    assert.equal(t.fullscreen.toggle(), false)
    t.push(state("starting"))
    assert.equal(t.fullscreen.toggle(), true)
    assert.equal(t.fullscreen.toggle(), true) // and not after all
    t.push(state("playing"))
    assert.equal(t.fullscreen.active.value, false)
    t.push(state("stopped"))
    t.push(state("starting", { launch: 2 }))
    t.fullscreen.toggle()
    t.push(state("playing", { launch: 2 }))
    assert.equal(t.fullscreen.active.value, true)
  })

  test("a window that left by itself takes the view with it, and isn't asked to leave", async () => {
    const t = pageSetup()
    t.push(state("playing"))
    await t.fullscreen.playFullscreen()
    t.leaveWindow()
    assert.equal(t.fullscreen.active.value, false)
    assert.deepEqual(t.window, [true])
  })

  test("a window that can't go fullscreen leaves the view in the panel, and says so", async () => {
    const t = pageSetup()
    t.refuseWindow("no window")
    t.push(state("playing"))
    await t.fullscreen.playFullscreen()
    await turn()
    assert.equal(t.fullscreen.active.value, false)
    assert.deepEqual(t.errors, ["Failed to go fullscreen: no window"])
  })

  test("the handlers: a held key acts once, and the leave key is taken only in fullscreen", () => {
    const t = pageSetup()
    const { "play.fullscreen": toggle, "play.leaveFullscreen": leave } = t.fullscreen.keymapHandlers()
    assert.equal(toggle(key()), false)
    assert.equal(leave(key()), false)
    t.push(state("playing"))
    assert.equal(leave(key()), false)
    assert.equal(toggle(key()), true)
    assert.equal(toggle(key(true)), true)
    assert.equal(t.fullscreen.active.value, true)
    assert.equal(leave(key()), true)
    assert.equal(leave(key(true)), true)
    assert.deepEqual(t.window, [true, false])
  })

  test("which key presses are its own: F11 always, Ctrl+Esc in fullscreen, plain Esc never; rebinding moves them", () => {
    const t = pageSetup()
    t.push(state("playing"))
    const press = (code: string, extra: { ctrlKey?: boolean; repeat?: boolean } = {}) => ({
      key: code, code, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, repeat: false, ...extra,
    })
    assert.equal(t.fullscreen.claims(press("F11")), true)
    assert.equal(t.fullscreen.claims(press("Escape", { ctrlKey: true })), false, "it leaves the game view then")
    t.fullscreen.toggle()
    assert.equal(t.fullscreen.claims(press("Escape", { ctrlKey: true })), true)
    assert.equal(t.fullscreen.claims(press("Escape")), false)
    assert.equal(t.fullscreen.claims(press("KeyW")), false)
    keymap.bind("play.fullscreen", ["F10"])
    assert.equal(t.fullscreen.claims(press("F11")), false)
    assert.equal(t.fullscreen.claims(press("F10")), true)
  })

  test("the hint names the keys that can leave (not Ctrl+Esc on Windows, which opens its Start menu), and the pause", () => {
    assert.equal(fullscreenHint(false, "Mozilla/5.0 (Windows NT 10.0)"), "Press F11 to leave fullscreen")
    assert.equal(fullscreenHint(false, "Mozilla/5.0 (X11; Linux x86_64)"), "Press F11 or Ctrl+Esc to leave fullscreen")
    assert.equal(fullscreenHint(true, "Mozilla/5.0 (Windows NT 10.0)"), "Game paused · Press F11 to leave fullscreen")
  })

  test("the shortcuts list has both, and nothing else of the global scope uses their keys", () => {
    const rows = keymap.describe().filter((row) => row.id.startsWith("play."))
    assert.deepEqual(rows.map((row) => [row.id, row.scopeTitle, row.chords]), [
      ["play.fullscreen", "Everywhere", ["F11"]],
      ["play.leaveFullscreen", "Everywhere", ["Ctrl+Esc"]],
    ])
    assert.deepEqual(keymap.conflicts(), [])
  })
})
