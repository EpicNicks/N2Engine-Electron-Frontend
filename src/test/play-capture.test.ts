import { test, describe } from "node:test"
import * as assert from "node:assert/strict"
import { CaptureRefusedMessage, MouseCapture, PlayPointerEvent } from "../renderer/play-capture"
import { InputForwarder } from "../renderer/play-input"
import { PlayInputEvent } from "../shared/api"

const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

/** A pointer event: a move that changes no button unless said otherwise */
const event = (init: Partial<PlayPointerEvent> = {}): PlayPointerEvent => ({
  button: -1,
  buttons: 0,
  clientX: 0,
  clientY: 0,
  movementX: 0,
  movementY: 0,
  ...init,
})

/** A capture over a real forwarder; the frame is twice the size of the view on screen, and its middle is 400,300 */
function setup() {
  const sent: PlayInputEvent[] = []
  const forwarder = new InputForwarder({
    send: async (events) => void sent.push(...events.map((e) => ({ ...e }))),
    schedule: (callback) => {
      let cancelled = false
      queueMicrotask(() => {
        if (!cancelled) callback()
      })
      return () => void (cancelled = true)
    },
    onError: (e) => assert.fail(String(e)),
  })
  const state = { live: true, paused: false, locks: 0, unlocks: 0, refuse: null as null | "reject" | "throw" }
  const capture = new MouseCapture({
    input: forwarder,
    lock: () => {
      state.locks++
      if (state.refuse === "throw") throw new Error("no pointer lock")
      return state.refuse === "reject" ? Promise.reject(new Error("refused")) : Promise.resolve()
    },
    unlock: () => void state.unlocks++,
    live: () => state.live,
    paused: () => state.paused,
    framePixel: (e) => ({ x: e.clientX * 2, y: e.clientY * 2 }),
    frameDelta: (m) => ({ x: m.x * 2, y: m.y * 2 }),
    frameCenter: () => ({ x: 400, y: 300 }),
  })
  /** What has been sent since the last call */
  const take = async (): Promise<PlayInputEvent[]> => {
    await turn()
    return sent.splice(0)
  }
  const grab = (): void => {
    capture.request()
    capture.lockChanged(true)
  }
  const move = (movementX: number, movementY: number): void =>
    capture.pointer("move", event({ movementX, movementY, clientX: 10, clientY: 10 }))
  return { capture, forwarder, state, take, grab, move }
}

describe("asking for the mouse", () => {
  test("pending until the lock is granted, then captured", () => {
    const t = setup()
    assert.equal(t.capture.status.value, "off")
    t.capture.request()
    assert.equal(t.capture.status.value, "pending")
    assert.equal(t.state.locks, 1)
    t.capture.request() // already asked
    assert.equal(t.state.locks, 1)
    t.capture.lockChanged(true)
    assert.equal(t.capture.status.value, "captured")
    assert.equal(t.capture.captured, true)
    t.capture.request()
    assert.equal(t.state.locks, 1)
  })

  test("only while a game is live", () => {
    const t = setup()
    t.state.live = false
    t.capture.request()
    assert.equal(t.capture.status.value, "off")
    assert.equal(t.state.locks, 0)
  })

  test("a lock nobody asked for, or no longer wanted, is let go", () => {
    const t = setup()
    t.capture.lockChanged(true)
    assert.equal(t.capture.status.value, "off")
    assert.equal(t.state.unlocks, 1)
    t.capture.request()
    t.capture.release() // the view lost focus before the answer
    assert.equal(t.capture.status.value, "off")
    t.capture.lockChanged(true)
    assert.equal(t.capture.status.value, "off")
    assert.equal(t.state.unlocks, 3)
  })

  test("a refusal (pointerlockerror, a rejected or a throwing request) is said, and the next request clears it", async () => {
    for (const how of ["reject", "throw"] as const) {
      const t = setup()
      t.state.refuse = how
      t.capture.request()
      await turn()
      assert.equal(t.capture.status.value, "off", how)
      assert.equal(t.capture.refusal.value, CaptureRefusedMessage, how)
      t.state.refuse = null
      t.capture.request()
      assert.equal(t.capture.refusal.value, null)
      t.capture.refused() // pointerlockerror
      assert.equal(t.capture.status.value, "off")
      assert.equal(t.capture.refusal.value, CaptureRefusedMessage)
    }
  })

  test("an error while nothing is asked for says nothing", () => {
    const t = setup()
    t.capture.refused()
    assert.equal(t.capture.refusal.value, null)
    t.grab()
    t.capture.refused()
    assert.equal(t.capture.status.value, "captured")
  })

  test("a pointerlockchange without the lock while pending (the end of an earlier one) doesn't cancel the request", () => {
    const t = setup()
    t.capture.request()
    t.capture.lockChanged(false)
    assert.equal(t.capture.status.value, "pending")
  })
})

describe("captured movement", () => {
  test("adds to where the game's pointer already is, in frame pixels, with no edge", async () => {
    const t = setup()
    t.capture.pointer("move", event({ clientX: 50, clientY: 40 }))
    assert.deepEqual(await t.take(), [{ type: "pointer", x: 100, y: 80 }])
    t.grab()
    assert.deepEqual(await t.take(), []) // starting turns nothing
    t.move(3, -4)
    assert.deepEqual(await t.take(), [{ type: "pointer", x: 106, y: 72 }])
    // A run of moves is where it ended up, none of the movement lost
    t.move(-1000, -1000)
    t.move(-1000, 0)
    assert.deepEqual(await t.take(), [{ type: "pointer", x: -3894, y: -1928 }])
    t.move(100000, 0)
    assert.deepEqual(await t.take(), [{ type: "pointer", x: 196106, y: -1928 }])
  })

  test("starts at the frame's middle when the game was never sent a position", async () => {
    const t = setup()
    t.grab()
    t.move(1, 1)
    assert.deepEqual(await t.take(), [{ type: "pointer", x: 402, y: 302 }])
  })

  test("a move of nothing, or without numbers, sends nothing", async () => {
    const t = setup()
    t.grab()
    t.move(0, 0)
    t.move(NaN, 1)
    t.move(undefined as unknown as number, 0)
    assert.deepEqual(await t.take(), [])
  })

  test("buttons go to the game without a position, including one pressed or released while another is held", async () => {
    const t = setup()
    t.grab()
    t.capture.pointer("down", event({ button: 2, buttons: 2, clientX: 5, clientY: 5 }))
    t.capture.pointer("move", event({ button: 0, buttons: 3 })) // left pressed while right is held
    t.capture.pointer("move", event({ button: 2, buttons: 1 })) // right released first
    t.capture.pointer("up", event({ button: 0, buttons: 0 }))
    assert.deepEqual(await t.take(), [
      { type: "mouseButton", button: "Right", down: true },
      { type: "mouseButton", button: "Left", down: true },
      { type: "mouseButton", button: "Right", down: false },
      { type: "mouseButton", button: "Left", down: false },
    ])
    assert.equal(t.forwarder.anyHeld, false)
  })

  test("while the game is paused the movement is dropped: resuming turns nothing", async () => {
    const t = setup()
    t.grab()
    t.move(1, 0)
    await t.take()
    t.state.paused = true
    t.move(500, 500)
    assert.deepEqual(await t.take(), [])
    assert.equal(t.capture.status.value, "captured")
    t.state.paused = false
    t.move(1, 0)
    assert.deepEqual(await t.take(), [{ type: "pointer", x: 404, y: 300 }])
  })
})

describe("ending a capture", () => {
  for (const [name, end] of [
    ["the browser letting go (Escape)", (c: MouseCapture) => c.lockChanged(false)],
    ["the view losing focus", (c: MouseCapture) => c.release()],
    ["an Escape the page gets", (c: MouseCapture) => void c.takesKey("Escape", false)],
  ] as const) {
    test(`${name} releases every key and button`, async () => {
      const t = setup()
      t.grab()
      t.forwarder.key("KeyW", true)
      t.capture.pointer("down", event({ button: 0, buttons: 1 }))
      await t.take()
      end(t.capture)
      assert.equal(t.capture.status.value, "off")
      assert.equal(t.forwarder.anyHeld, false)
      assert.deepEqual(await t.take(), [{ type: "releaseAll" }])
      // The button's own release, arriving afterwards, moves nothing
      t.capture.pointer("up", event({ button: 0, clientX: 1, clientY: 1 }))
      t.capture.lockChanged(false)
      assert.deepEqual((await t.take()).filter((e) => e.type !== "pointer"), [])
    })
  }

  test("the editor's own release unlocks the pointer", () => {
    const t = setup()
    t.grab()
    t.capture.release()
    assert.equal(t.state.unlocks, 1)
    t.capture.release()
    assert.equal(t.state.unlocks, 1)
  })

  test("the game's pointer stays put until a button is pressed in the view", async () => {
    const t = setup()
    t.grab()
    t.move(100, 0)
    t.capture.lockChanged(false)
    await t.take()
    // Hovering, a release and a button change that releases: no position
    t.capture.pointer("move", event({ clientX: 10, clientY: 10 }))
    t.capture.pointer("up", event({ button: 0, clientX: 10, clientY: 10 }))
    t.capture.pointer("move", event({ button: 2, buttons: 0, clientX: 10, clientY: 10 }))
    assert.deepEqual(await t.take(), [])
    t.capture.pointer("down", event({ button: 0, buttons: 1, clientX: 20, clientY: 30 }))
    assert.deepEqual(await t.take(), [
      { type: "pointer", x: 40, y: 60 },
      { type: "mouseButton", button: "Left", down: true },
    ])
    t.capture.pointer("up", event({ button: 0, clientX: 21, clientY: 31 }))
    await t.take()
    t.capture.pointer("move", event({ clientX: 22, clientY: 32 }))
    assert.deepEqual(await t.take(), [{ type: "pointer", x: 44, y: 64 }])
  })

  test("capturing again carries on from there, also after a capture that moved nothing", async () => {
    const t = setup()
    t.grab()
    t.move(100, 50)
    await t.take()
    t.capture.lockChanged(false)
    t.capture.pointer("move", event({ clientX: 1, clientY: 1 })) // on the way to the button
    t.grab()
    t.capture.lockChanged(false) // and again, with no movement: still parked
    t.capture.pointer("move", event({ clientX: 2, clientY: 2 }))
    t.grab()
    await t.take()
    t.move(1, 1)
    assert.deepEqual(await t.take(), [{ type: "pointer", x: 602, y: 402 }])
  })

  test("a capture that moved nothing leaves hovering as it was", async () => {
    const t = setup()
    t.grab()
    t.capture.lockChanged(false)
    t.capture.pointer("move", event({ clientX: 3, clientY: 4 }))
    assert.deepEqual(await t.take(), [{ type: "pointer", x: 6, y: 8 }])
  })

  test("reset (the game went, or another starts) sends nothing and forgets the last capture", async () => {
    const t = setup()
    t.grab()
    t.move(100, 0)
    await t.take()
    t.forwarder.reset()
    t.capture.reset()
    assert.equal(t.capture.status.value, "off")
    assert.equal(t.state.unlocks, 1)
    t.capture.lockChanged(false)
    assert.deepEqual(await t.take(), [])
    // The next game: hovering is sent again, and a capture starts afresh
    t.grab()
    t.move(1, 1)
    assert.deepEqual(await t.take(), [{ type: "pointer", x: 402, y: 302 }])
  })
})

describe("Escape", () => {
  test("releasing with it keeps it from the game, with the repeats of a key held on", async () => {
    const t = setup()
    t.grab()
    assert.equal(t.capture.takesKey("Escape", false), true)
    assert.equal(t.capture.status.value, "off")
    assert.equal(t.capture.takesKey("Escape", true), true)
    assert.deepEqual(await t.take(), [])
  })

  test("a repeat of an Escape the browser kept is not a press", () => {
    const t = setup()
    t.grab()
    t.capture.lockChanged(false)
    assert.equal(t.capture.takesKey("Escape", true), true)
  })

  test("otherwise Escape and its repeats are the game's, as every other key is", () => {
    const t = setup()
    assert.equal(t.capture.takesKey("Escape", false), false)
    t.forwarder.key("Escape", true)
    assert.equal(t.capture.takesKey("Escape", true), false)
    t.grab()
    assert.equal(t.capture.takesKey("KeyW", false), false)
    assert.equal(t.capture.status.value, "captured")
  })

  test("while the request is pending it cancels it", () => {
    const t = setup()
    t.capture.request()
    assert.equal(t.capture.takesKey("Escape", false), true)
    assert.equal(t.capture.status.value, "off")
  })
})
