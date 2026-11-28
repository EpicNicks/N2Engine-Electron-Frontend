/// <reference path="../renderer/globals.d.ts" />
// Capturing the mouse in the viewport panel while a game is live (play-capture.ts, play-capture-view.tsx): the control,
// the view's events and what reaches SendInput. jsdom has no Pointer Lock, pointer capture or layout, so they are faked.
import "./setup"
import { test, describe, beforeEach, afterEach } from "node:test"
import * as assert from "node:assert/strict"
import { act, fireEvent, type RenderResult } from "@testing-library/preact"
import { signal } from "@preact/signals"
import { Viewport } from "../renderer/viewport-panel"
import { CaptureRefusedMessage } from "../renderer/play-capture"
import { PlayFullscreen, playFullscreenModel } from "../renderer/play-fullscreen"
import type { PlayInputEvent } from "../shared/api"
import { buildTree, emptySelection } from "../renderer/hierarchy-tree"
import { rig } from "../test/viewport-rig"
import { renderWithApp } from "./helpers"

const turn = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5))

describe("capturing the mouse in the game view", () => {
  let sent: PlayInputEvent[]
  let locked: Element | null
  let lockRequests: Element[]
  let exits: number
  let live: ReturnType<typeof signal<boolean>>
  let paused: ReturnType<typeof signal<boolean>>
  let view: RenderResult
  let host: HTMLElement
  const restores: Array<() => void> = []

  /** Replaces a property for one test */
  const fake = (target: object, name: string, value: PropertyDescriptor): void => {
    const original = Object.getOwnPropertyDescriptor(target, name)
    Object.defineProperty(target, name, { configurable: true, ...value })
    restores.push(() => {
      if (original) Object.defineProperty(target, name, original)
      else Reflect.deleteProperty(target, name)
    })
  }
  const value = (v: unknown): PropertyDescriptor => ({ writable: true, value: v })
  const lockChange = (): void => void document.dispatchEvent(new window.Event("pointerlockchange"))

  beforeEach(async () => {
    sent = []
    locked = null
    lockRequests = []
    exits = 0
    live = signal(true)
    paused = signal(false)
    fake(globalThis, "requestAnimationFrame", value((callback: (now: number) => void) => setTimeout(() => callback(0), 0)))
    fake(globalThis, "cancelAnimationFrame", value((id: ReturnType<typeof setTimeout>) => clearTimeout(id)))
    fake(globalThis, "ResizeObserver", value(class { observe() {} disconnect() {} }))
    fake(globalThis, "matchMedia", value(() => ({ addEventListener() {} })))
    fake(window.HTMLCanvasElement.prototype, "getContext", value(() => null))
    // The frame is 800x600, shown at half that size
    fake(window.HTMLCanvasElement.prototype, "getBoundingClientRect", value(() => ({ left: 0, top: 0, width: 400, height: 300 })))
    fake(document, "pointerLockElement", { get: () => locked })
    fake(document, "exitPointerLock", value(() => {
      exits++
      locked = null
      lockChange()
    }))
    // Granted when the test says so (grant)
    fake(window.HTMLElement.prototype, "requestPointerLock", value(function (this: Element) {
      lockRequests.push(this)
      return Promise.resolve()
    }))
    fake(window.HTMLElement.prototype, "setPointerCapture", value(() => {
      if (locked) throw new window.DOMException("the pointer is locked", "InvalidStateError")
    }))
    fake(window.HTMLElement.prototype, "hasPointerCapture", value(() => false))
    fake(window.HTMLElement.prototype, "releasePointerCapture", value(() => {}))
    fake(window, "engine", value({ isConnected: () => false }))
    fake(window, "play", value({
      state: () => ({ status: "stopped" }),
      sendInput: async (events: PlayInputEvent[]) => void sent.push(...events.map((e) => ({ ...e }))),
    }))
    const controller = rig().controller
    view = renderWithApp(<Viewport />, {
      store: {
        connected: signal(true),
        scene: signal({ uuid: "s" }) as never,
        busy: signal(null),
        canEdit: signal(false) as never,
        serverInfo: signal(null),
        frameChangeCount: signal(0),
        sceneChangeCount: signal(0),
        lastSceneChange: signal(null),
        sceneReplacedCount: signal(0),
        clientStats: undefined,
        reportError: () => {},
      },
      scene: { selectedId: signal(null) },
      hierarchy: {
        selection: signal(emptySelection) as never,
        tree: signal(buildTree([])) as never,
        response: signal(null),
      },
      viewport: controller,
      play: { live: live as never, paused: paused as never, failure: async () => {} },
    })
    await act(async () => void (await turn()))
    host = view.container.querySelector<HTMLElement>(".viewport-container")!
  })

  /** Preact runs an unmounted component's effect cleanups after the next paint: act runs them now, while the fakes are there */
  const close = async (): Promise<void> => {
    await act(() => void view.unmount())
  }

  afterEach(async () => {
    await close()
    playFullscreenModel.value = null
    restores.splice(0).reverse().forEach((restore) => restore())
  })

  const button = (): HTMLButtonElement => view.getByRole("button", { name: /Capture mouse|Mouse captured/ }) as HTMLButtonElement
  const pointer = (type: string, init: { button?: number; buttons?: number; x?: number; y?: number; dx?: number; dy?: number } = {}): void => {
    const event = new window.PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      button: init.button ?? -1,
      buttons: init.buttons ?? 0,
      clientX: init.x ?? 0,
      clientY: init.y ?? 0,
    })
    Object.defineProperty(event, "movementX", { value: init.dx ?? 0 })
    Object.defineProperty(event, "movementY", { value: init.dy ?? 0 })
    host.dispatchEvent(event)
  }
  const take = async (): Promise<PlayInputEvent[]> => {
    await act(async () => void (await turn()))
    return sent.splice(0)
  }
  /** The browser grants the lock */
  const grant = async (): Promise<void> => {
    await act(() => {
      locked = lockRequests[lockRequests.length - 1]
      lockChange()
    })
  }
  const capture = async (): Promise<void> => {
    await act(() => void fireEvent.click(button()))
    await grant()
    await take()
  }

  test("in Play Fullscreen the mouse can still be captured, and F11 over a captured view stays the editor's", async () => {
    const covering = signal(false)
    await act(() => {
      playFullscreenModel.value = {
        active: covering,
        claims: (e: { code: string }) => e.code === "F11",
        leave: () => {},
      } as unknown as PlayFullscreen
    })
    await act(() => void (covering.value = true))
    assert.ok(host.classList.contains("fullscreen"))
    // The stylesheet keeps the live game's tools (and so the control) over a fullscreen view
    assert.ok(button().parentElement!.classList.contains("play"))
    await capture()
    assert.equal(lockRequests[0], host)
    assert.ok(button().classList.contains("captured"), "the stylesheet hides it while captured")
    await act(() => void fireEvent.keyDown(host, { code: "F11", key: "F11" }))
    assert.equal(locked, host, "the capture stays")
    assert.ok(!(await take()).some((e) => e.type === "key"))
  })

  test("the control is there only while a game is live, and a click in the view doesn't capture", async () => {
    assert.equal(button().textContent, "Capture mouse")
    pointer("pointerdown", { button: 0, buttons: 1 })
    pointer("pointerup", { button: 0 })
    assert.equal(lockRequests.length, 0)
    await act(() => void (live.value = false))
    assert.equal(view.queryByRole("button", { name: /Capture mouse/ }), null)
  })

  test("the control locks the pointer to the view, which then has the keys; movement accumulates in frame pixels", async () => {
    pointer("pointermove", { x: 100, y: 50 })
    assert.deepEqual(await take(), [{ type: "pointer", x: 200, y: 100 }])
    button().focus()
    await act(() => void fireEvent.click(button()))
    assert.deepEqual(lockRequests, [host])
    assert.equal(document.activeElement, host)
    await grant()
    assert.equal(button().textContent, "Mouse captured (Esc releases)")
    await take()
    pointer("pointermove", { x: 100, y: 50, dx: 500, dy: -10 })
    assert.deepEqual(await take(), [{ type: "pointer", x: 1200, y: 80 }])
    pointer("pointermove", { x: 100, y: 50, dx: 500, dy: 0 })
    assert.deepEqual(await take(), [{ type: "pointer", x: 2200, y: 80 }])
  })

  test("buttons and the wheel still reach the game, with no pointer capture while locked", async () => {
    await capture()
    // setPointerCapture throws here: calling it would end the handler before the press was sent
    pointer("pointerdown", { button: 2, buttons: 2 })
    pointer("pointermove", { button: 0, buttons: 3 })
    fireEvent.wheel(host, { deltaY: -100 })
    pointer("pointermove", { button: 0, buttons: 2 })
    pointer("pointerup", { button: 2 })
    assert.deepEqual(await take(), [
      { type: "mouseButton", button: "Right", down: true },
      { type: "mouseButton", button: "Left", down: true },
      { type: "scroll", x: 0, y: 1 },
      { type: "mouseButton", button: "Left", down: false },
      { type: "mouseButton", button: "Right", down: false },
    ])
  })

  test("the browser releasing it (Escape) releases the keys; hovering then sends nothing until a click", async () => {
    await capture()
    fireEvent.keyDown(host, { code: "KeyW" })
    pointer("pointermove", { dx: 10, dy: 10 })
    await take()
    await act(() => {
      locked = null
      lockChange()
    })
    assert.equal(button().textContent, "Capture mouse")
    assert.deepEqual(await take(), [{ type: "releaseAll" }])
    // The Escape's key-up, and a repeat of one still held, say nothing to the game
    fireEvent.keyDown(host, { code: "Escape", repeat: true })
    fireEvent.keyUp(host, { code: "Escape" })
    pointer("pointermove", { x: 30, y: 30 })
    assert.deepEqual(await take(), [])
    pointer("pointerdown", { button: 0, buttons: 1, x: 30, y: 30 })
    assert.deepEqual(await take(), [
      { type: "pointer", x: 60, y: 60 },
      { type: "mouseButton", button: "Left", down: true },
    ])
    // The next Escape is the game's
    fireEvent.keyDown(host, { code: "Escape" })
    assert.deepEqual(await take(), [{ type: "key", key: "Escape", down: true }])
  })

  test("an Escape the page gets releases it and isn't sent", async () => {
    await capture()
    assert.equal(fireEvent.keyDown(host, { code: "Escape" }), false)
    fireEvent.keyUp(host, { code: "Escape" })
    assert.equal(exits, 1)
    assert.equal(button().textContent, "Capture mouse")
    assert.deepEqual(await take(), [])
  })

  test("losing focus releases it", async () => {
    await capture()
    fireEvent.keyDown(host, { code: "KeyW" })
    await take()
    await act(() => host.blur())
    assert.equal(exits, 1)
    assert.equal(button().textContent, "Capture mouse")
    assert.deepEqual(await take(), [{ type: "releaseAll" }])
  })

  test("Ctrl+Esc leaves the view and releases it", async () => {
    await capture()
    await act(() => void fireEvent.keyDown(host, { code: "Escape", ctrlKey: true }))
    assert.equal(exits, 1)
    assert.notEqual(document.activeElement, host)
    assert.deepEqual(await take(), [])
  })

  test("the game going releases it, and nothing more is sent", async () => {
    await capture()
    fireEvent.keyDown(host, { code: "KeyW" })
    await take()
    await act(() => void (live.value = false))
    assert.equal(exits, 1)
    assert.equal(locked, null)
    assert.deepEqual(await take(), [])
  })

  test("a lock granted after the game went is let go", async () => {
    await act(() => void fireEvent.click(button()))
    await act(() => void (live.value = false))
    await grant()
    assert.equal(exits, 1)
    assert.equal(locked, null)
  })

  test("a paused game isn't moved", async () => {
    await capture()
    await act(() => void (paused.value = true))
    pointer("pointermove", { dx: 100, dy: 100 })
    assert.deepEqual(await take(), [])
  })

  test("a refused lock is said beside the control", async () => {
    await act(() => void fireEvent.click(button()))
    await act(() => void document.dispatchEvent(new window.Event("pointerlockerror")))
    assert.equal(view.getByRole("status").textContent, CaptureRefusedMessage)
    await act(() => void fireEvent.click(button()))
    assert.equal(view.queryByRole("status"), null)
    assert.equal(lockRequests.length, 2)
  })

  test("Enter and Space on the control are the control's, not the game's", async () => {
    for (const code of ["Enter", "Space"]) {
      assert.equal(fireEvent.keyDown(button(), { code }), true, `${code} down`)
      assert.equal(fireEvent.keyUp(button(), { code }), true, `${code} up`)
    }
    assert.deepEqual(await take(), [])
  })

  test("closing the panel releases the mouse and what is held", async () => {
    await capture()
    fireEvent.keyDown(host, { code: "KeyW" })
    await take()
    await close()
    await turn()
    assert.equal(exits, 1)
    assert.deepEqual(sent, [{ type: "releaseAll" }])
  })
})
