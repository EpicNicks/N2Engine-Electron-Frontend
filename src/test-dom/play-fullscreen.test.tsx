/// <reference path="../renderer/globals.d.ts" />
// Play Fullscreen (issue #86) in the page: the toolbar's button, the viewport restyled without being mounted again, the
// keys that are the editor's and those that stay the game's, and the stylesheet that lets the view cover the window.
import "./setup"
import { describe, test, beforeEach, afterEach } from "node:test"
import * as assert from "node:assert/strict"
import * as fs from "node:fs"
import * as path from "node:path"
import { act, fireEvent, screen } from "@testing-library/preact"
import { signal } from "@preact/signals-core"
import { renderWithApp } from "./helpers"
import { ClientStats } from "../renderer/client-stats"
import { PlayButtons } from "../renderer/editor"
import { buildTree, emptySelection } from "../renderer/hierarchy-tree"
import { useKeymapActions } from "../renderer/keymap-hooks"
import { PlayController, PlayControllerApi } from "../renderer/play-controller"
import { PlayFullscreen, playFullscreenModel } from "../renderer/play-fullscreen"
import { Viewport } from "../renderer/viewport-panel"
import { InitialPlayState, PlayInputEvent, PlayState } from "../shared/api"

const wait = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 10))

/** What jsdom lacks and the viewport panel needs (see viewport-stats.test.tsx), put back after each test */
function graphics(): { contexts: () => number; restore: () => void } {
  const originals = new Map<string, PropertyDescriptor | undefined>()
  const define = (target: object, name: string, value: unknown) => {
    if (target === globalThis) originals.set(name, Object.getOwnPropertyDescriptor(target, name))
    Object.defineProperty(target, name, { configurable: true, writable: true, value })
  }
  define(globalThis, "requestAnimationFrame", (callback: () => void) => setTimeout(callback, 0))
  define(globalThis, "cancelAnimationFrame", (id: ReturnType<typeof setTimeout>) => clearTimeout(id))
  define(globalThis, "ResizeObserver", class { observe() {} disconnect() {} })
  define(globalThis, "matchMedia", () => ({ addEventListener() {} }))
  const canvas = Object.getPrototypeOf(document.createElement("canvas")) as { getContext: unknown }
  const getContext = canvas.getContext
  let contexts = 0
  canvas.getContext = function (this: HTMLCanvasElement) {
    // The renderer asks for the frame canvas's context once, when it is made
    if (this.classList.contains("viewport")) contexts++
    return null
  }
  return {
    contexts: () => contexts,
    restore: () => {
      canvas.getContext = getContext
      for (const [name, descriptor] of originals) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor)
        else Reflect.deleteProperty(globalThis, name)
      }
    },
  }
}

function setup() {
  let current: PlayState = InitialPlayState
  let listener: (next: PlayState) => void = () => {}
  const sent: PlayInputEvent[] = []
  const calls: string[] = []
  const api: PlayControllerApi = {
    state: () => current,
    onStateChange: (l) => (listener = l),
    start: async () => void calls.push("start"),
    stop: async () => {},
    setPaused: async () => {},
    step: async () => {},
    refresh: async () => current,
    pollEvents: async () => ({ epoch: 1, nextSeq: 0, dropped: 0, events: [] }) as never,
  }
  const page = window as unknown as Record<string, unknown>
  page.engine = { isConnected: () => false }
  page.play = {
    state: () => current,
    renderFrame: () => new Promise(() => {}),
    setViewportSize: async () => {},
    sendInput: async (events: PlayInputEvent[]) => void sent.push(...events),
  }
  const play = new PlayController({
    api,
    setPlayMode: () => {},
    canStart: () => true,
    addLog: () => {},
    note: () => {},
    onError: () => {},
    every: () => () => {},
    eventOptions: { timers: { setTimeout: () => 0, clearTimeout: () => {} } },
  })
  const windowCalls: boolean[] = []
  const fullscreen = new PlayFullscreen({
    play,
    window: { set: async (value) => void windowCalls.push(value), onLeft: () => {} },
    showViewport: () => {},
    onError: (what) => assert.fail(what),
  })
  playFullscreenModel.value = fullscreen
  const app = {
    store: {
      connected: signal(false),
      busy: signal(null),
      hostSummary: signal("Not connected"),
      hostReadOnly: signal(false),
      remote: signal(false),
      scene: signal(null),
      canEdit: signal(false),
      serverInfo: signal(null),
      frameChangeCount: signal(0),
      sceneChangeCount: signal(0),
      lastSceneChange: signal(null),
      sceneReplacedCount: signal(0),
      clientStats: new ClientStats(() => 0),
    },
    scene: { selectedId: signal(null) },
    // A local project: no Remote Play
    remotePlay: { availability: signal({ available: false, reason: null }) },
    hierarchy: { selection: signal(emptySelection), tree: signal(buildTree([])), response: signal(null) },
    viewport: {
      onFrameNeeded: () => {},
      setHostSize: () => {},
      setPixelRatio: () => {},
      setSize: () => false,
      disconnected: () => {},
      loadTarget: async () => {},
      reloadBounds: () => {},
      objectsChanged: () => {},
      hover: () => {},
      overlayVersion: signal(0),
      viewPreferences: signal({}),
      mode: signal("none"),
      target: signal(null),
      selectionBounds: signal([]),
    },
    play,
  }
  return {
    app: app as never,
    play,
    fullscreen,
    sent,
    calls,
    windowCalls,
    push: (status: PlayState["status"]) =>
      act(() => {
        current = { ...InitialPlayState, status, launch: 1 }
        listener(current)
      }),
  }
}

/** The editor's part: the buttons, the keymap's actions (editor.tsx) and, when asked for, the viewport */
function Page(props: { viewport: boolean }) {
  useKeymapActions(playFullscreenModel.peek()!.keymapHandlers())
  return (
    <>
      <PlayButtons />
      {props.viewport && <Viewport />}
    </>
  )
}

describe("Play Fullscreen in the page", () => {
  let canvas: ReturnType<typeof graphics>
  beforeEach(() => {
    canvas = graphics()
  })
  afterEach(() => {
    playFullscreenModel.value?.dispose()
    playFullscreenModel.value = null
    canvas.restore()
  })

  const view = () => screen.getByLabelText("Viewport")
  const covering = () => view().classList.contains("fullscreen")
  const keyDown = (target: Element, code: string, extra: KeyboardEventInit = {}) =>
    act(() => void fireEvent.keyDown(target, { code, key: code, ...extra }))
  const keyUp = (target: Element, code: string) => act(() => void fireEvent.keyUp(target, { code, key: code }))

  test("the button starts a game, and the same view covers the window once it is live", async () => {
    const t = setup()
    const rendered = renderWithApp(<Page viewport />, t.app)
    const button = screen.getByRole("button", { name: /Play Fullscreen/ }) as HTMLButtonElement
    assert.equal(button.disabled, false)
    assert.equal(button.title, "Play the open scene in fullscreen (F11)")
    const before = view()
    const canvases = Array.from(rendered.container.querySelectorAll("canvas"))
    await act(async () => void fireEvent.click(button))
    assert.deepEqual(t.calls, ["start"])
    t.push("starting")
    assert.equal(button.disabled, true)
    assert.equal(covering(), false)
    await t.push("playing")
    await wait()
    assert.equal(covering(), true)
    assert.deepEqual(t.windowCalls, [true])
    assert.equal(document.activeElement, view(), "the keys are the game's at once")
    assert.match(screen.getByText(/to leave fullscreen/).className, /viewport-fullscreen-hint/)

    // Nothing was mounted again: the renderer and the input forwarder are the ones from before
    assert.equal(view(), before)
    assert.deepEqual(Array.from(rendered.container.querySelectorAll("canvas")), canvases)
    assert.equal(canvas.contexts(), 1)

    await t.push("paused")
    assert.ok(screen.getByText(/^Game paused/).classList.contains("paused"), "the line stays while paused")
    await t.push("stopped")
    assert.equal(covering(), false)
    assert.equal(screen.queryByText(/to leave fullscreen/), null)
    assert.deepEqual(t.windowCalls, [true, false])
    assert.equal(canvas.contexts(), 1)
  })

  test("F11 toggles and neither its press nor its release reaches the game; Esc does and stays in fullscreen", async () => {
    const t = setup()
    renderWithApp(<Page viewport />, t.app)
    await t.push("playing")
    view().focus()
    await keyDown(view(), "F11")
    assert.equal(covering(), true)
    await keyDown(view(), "F11", { repeat: true })
    await keyUp(view(), "F11")
    assert.equal(covering(), true, "a held key acts once")
    await wait()
    assert.deepEqual(t.sent, [])

    await keyDown(view(), "Escape")
    await wait()
    await keyUp(view(), "Escape")
    await wait()
    assert.equal(covering(), true)
    assert.deepEqual(t.sent, [
      { type: "key", key: "Escape", down: true },
      { type: "key", key: "Escape", down: false },
    ])

    t.sent.length = 0
    await keyDown(view(), "F11")
    await keyUp(view(), "F11")
    await wait()
    assert.equal(covering(), false)
    assert.deepEqual(t.sent, [])
    assert.deepEqual(t.windowCalls, [true, false])
  })

  test("Ctrl+Esc leaves fullscreen and releases the game's keys; the view keeps them, and a second one leaves it", async () => {
    const t = setup()
    renderWithApp(<Page viewport />, t.app)
    await t.push("playing")
    view().focus()
    await keyDown(view(), "F11")
    await keyDown(view(), "ControlLeft", { ctrlKey: true })
    await wait()
    await keyDown(view(), "Escape", { ctrlKey: true })
    await keyUp(view(), "Escape")
    await keyUp(view(), "ControlLeft")
    await wait()
    assert.equal(covering(), false)
    assert.equal(document.activeElement, view())
    assert.deepEqual(t.sent, [{ type: "key", key: "LeftControl", down: true }, { type: "releaseAll" }])

    await keyDown(view(), "Escape", { ctrlKey: true })
    assert.notEqual(document.activeElement, view())
  })

  test("Exit fullscreen leaves it with the mouse, and the click isn't the game's", async () => {
    const t = setup()
    renderWithApp(<Page viewport />, t.app)
    await t.push("playing")
    view().focus()
    await keyDown(view(), "F11")
    await wait()
    const exit = screen.getByRole("button", { name: "Exit fullscreen (F11)" })
    assert.ok(exit.parentElement?.classList.contains("shown"), "shown when fullscreen begins")
    await act(() => {
      fireEvent.pointerDown(exit, { button: 0, pointerId: 1 })
      fireEvent.pointerUp(exit, { button: 0, pointerId: 1 })
      fireEvent.click(exit)
    })
    await wait()
    assert.equal(covering(), false)
    assert.equal(screen.queryByRole("button", { name: /Exit fullscreen/ }), null)
    assert.deepEqual(t.sent, [])
    assert.deepEqual(t.windowCalls, [true, false])
  })

  test("F11 works with the focus elsewhere, and is left alone without a game", async () => {
    const t = setup()
    renderWithApp(<Page viewport />, t.app)
    const stop = screen.getByRole("button", { name: /Stop/ })
    assert.equal(fireEvent.keyDown(stop, { code: "F11", key: "F11" }), true, "not taken")
    assert.deepEqual(t.windowCalls, [])
    await t.push("playing")
    let allowed = true
    await act(() => void (allowed = fireEvent.keyDown(stop, { code: "F11", key: "F11" })))
    assert.equal(allowed, false, "taken, so no menu accelerator runs too")
    assert.equal(covering(), true)
    assert.equal(document.activeElement, view())
  })

  test("a viewport that goes away gives the window back", async () => {
    const t = setup()
    const rendered = renderWithApp(<Page viewport />, t.app)
    await t.push("playing")
    await keyDown(view(), "F11")
    await wait()
    await act(() => void rendered.unmount())
    await wait()
    assert.equal(t.fullscreen.active.value, false)
    assert.deepEqual(t.windowCalls, [true, false])
  })
})

describe("the stylesheet under Play Fullscreen", () => {
  // The bundle is in dist/test-dom; jsdom applies no layout, so the rules are read as text
  const css = fs.readFileSync(path.join(__dirname, "..", "..", "src", "index.html"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "")
  const rules = Array.from(css.matchAll(/([^{}]+)\{([^{}]*)\}/g), (m) => ({ selector: m[1].trim(), body: m[2] }))
  const zIndex = (selector: string): number => {
    const found = rules.find((r) => r.selector === selector && /z-index/.test(r.body))
    assert.ok(found, selector)
    return Number(/z-index:\s*(\d+)/.exec(found.body)![1])
  }

  test("the view is fixed over the page, under the dialogs, the error banner and the menus", () => {
    assert.match(rules.find((r) => r.selector === ".viewport-container.fullscreen")!.body, /position: fixed; inset: 0/)
    const view = zIndex(".viewport-container.fullscreen")
    for (const above of [".modal-overlay", ".busy-overlay", ".error-banner", ".context-menu"]) {
      assert.ok(zIndex(above) > view, above)
    }
  })

  test("only the live game's tools show over the view, and Capture mouse goes while the mouse is captured", () => {
    const hidden = rules.filter((r) => /display: none/.test(r.body)).flatMap((r) => r.selector.split(",").map((s) => s.trim()))
    assert.ok(hidden.includes(".viewport-container.fullscreen > .viewport-tools:not(.play)"))
    assert.ok(hidden.includes(".viewport-container.fullscreen .viewport-capture.captured"))
    assert.ok(!hidden.includes(".viewport-container.fullscreen > .viewport-tools"))
    assert.ok(!hidden.includes(".viewport-container.fullscreen .viewport-capture"))
  })

  test("no ancestor of the viewport has a property that would hold a fixed element inside it", () => {
    const ancestors = /(^|[\s,>])(html|body|#app|\.editor|\.main-container|\.left-panel|\.right-panel|\.center-panel|\.center-region|\.bottom-panel|\.panel-group|\.tab-panel)([.:\[][^\s,>]*)?\s*(,|$)/
    const found = rules.filter((r) => ancestors.test(r.selector))
    assert.ok(found.length >= 8, "the selectors are still found")
    for (const rule of found) {
      assert.doesNotMatch(rule.body, /(^|[;\s])(transform|filter|backdrop-filter|perspective|contain|container-type|will-change)\s*:/, rule.selector)
    }
  })
})
