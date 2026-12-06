// Reaching a served web game Through the editor (protocol 1.43.0, frontend #106): EditorForward listens on this
// machine's loopback and carries each browser connection over PortOpen, PortData and PortClose. The host is a fake
// that echoes each stream (with a window it can shrink), and the browser is a real socket.
import { test, describe } from "node:test"
import * as assert from "node:assert/strict"
import * as net from "net"
import { EditorForward, NoPortClientReason, type PortClient } from "../main/editor-forward"
import type { PortInfo } from "../protocol/protocol.generated"
import type { GameForwardState } from "../shared/api"

const gate = { allowed: true, gate: "open", reason: "" }

/** A host whose streams echo what they are given; `window` caps what one PortData takes */
class EchoHost implements PortClient {
  streams = new Map<number, number[]>()
  opened = 0
  closed: number[] = []
  calls = 0
  window = Number.POSITIVE_INFINITY
  /** The game ends these streams once their bytes are delivered */
  ending = new Set<number>()
  failNext: Error | null = null
  refuseOpen: string | null = null
  private next = 1

  private ready(): number[] {
    return [...this.streams].filter(([id, bytes]) => bytes.length > 0 || this.ending.has(id)).map(([id]) => id)
  }

  async portOpen(): Promise<PortInfo> {
    this.calls++
    if (this.refuseOpen !== null) return { ...gate, ok: false, error: this.refuseOpen }
    const stream = this.next++
    this.opened++
    this.streams.set(stream, [])
    return { ...gate, ok: true, stream, ready: this.ready(), streams: this.streams.size }
  }

  async portData(stream: number, maxBytes: number, data: Uint8Array): Promise<{ info: PortInfo; data: Uint8Array }> {
    this.calls++
    if (this.failNext) {
      const error = this.failNext
      this.failNext = null
      throw error
    }
    if (stream === 0) return { info: { ...gate, ok: true, ready: this.ready(), streams: this.streams.size }, data: new Uint8Array(0) }
    const held = this.streams.get(stream)
    if (held === undefined) return { info: { ...gate, ok: false, error: `There is no stream ${stream}`, stream }, data: new Uint8Array(0) }
    const accepted = Math.min(data.length, this.window)
    held.push(...data.subarray(0, accepted))
    const out = Uint8Array.from(held.splice(0, maxBytes))
    const closed = this.ending.has(stream) && held.length === 0
    if (closed) this.streams.delete(stream)
    return { info: { ...gate, ok: true, stream, accepted, window: 1000, closed, ready: this.ready(), streams: this.streams.size }, data: out }
  }

  async portClose(stream: number): Promise<PortInfo> {
    this.calls++
    this.closed.push(stream)
    this.streams.delete(stream)
    return { ...gate, ok: true, stream, ready: this.ready(), streams: this.streams.size }
  }
}

const until = async (done: () => boolean, ms = 5000): Promise<void> => {
  const end = Date.now() + ms
  while (!done()) {
    if (Date.now() > end) throw new Error("timed out")
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

function make(host: PortClient | null) {
  const published: GameForwardState[] = []
  const forward = new EditorForward({ client: () => host, publish: (s) => published.push(s), pollMs: { busy: 2, idle: 5 } })
  return { forward, published }
}

const portOf = (url: string): number => Number(new URL(url).port)

/** Connects a browser-like socket and collects what it receives */
async function browser(url: string): Promise<{ socket: net.Socket; received: () => string; ended: () => boolean }> {
  const socket = net.connect(portOf(url), "127.0.0.1")
  let text = ""
  let ended = false
  socket.on("data", (chunk) => (text += chunk.toString("latin1")))
  socket.on("end", () => (ended = true))
  socket.on("close", () => (ended = true))
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", () => resolve())
    socket.once("error", reject)
  })
  socket.on("error", () => undefined)
  return { socket, received: () => text, ended: () => ended }
}

describe("EditorForward", () => {
  test("follows the served port with a local address whose connections reach the game", async () => {
    const host = new EchoHost()
    const { forward, published } = make(host)
    forward.follow(41234)
    assert.equal(forward.state.status, "connecting")
    await until(() => forward.state.status === "open")
    const url = forward.address()
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/$/)
    assert.equal(forward.followedPort, 41234)

    const one = await browser(url)
    one.socket.write("GET / HTTP/1.1\r\n\r\n")
    await until(() => one.received() === "GET / HTTP/1.1\r\n\r\n")
    const two = await browser(url)
    two.socket.write("second")
    await until(() => two.received() === "second")
    assert.equal(host.opened, 2, "a stream for each browser connection")

    one.socket.destroy()
    await until(() => host.closed.length === 1)
    assert.equal(forward.connectionCount, 1)

    forward.stop()
    assert.deepEqual(published.at(-1), { status: "idle", url: null, message: null })
    await until(() => host.closed.length === 2)
    await until(() => two.ended())
    await assert.rejects(browser(url), "the listener is gone")
  })

  test("bytes the host does not take at once are sent again, in order", async () => {
    const host = new EchoHost()
    host.window = 3
    const { forward } = make(host)
    forward.follow(1)
    await until(() => forward.state.status === "open")
    const b = await browser(forward.address())
    const text = "the quick brown fox jumps over the lazy dog".repeat(20)
    b.socket.write(text)
    await until(() => b.received().length === text.length)
    assert.equal(b.received(), text)
    forward.stop()
  })

  test("a large answer from the game arrives whole", async () => {
    const host = new EchoHost()
    const { forward } = make(host)
    forward.follow(1)
    await until(() => forward.state.status === "open")
    const b = await browser(forward.address())
    const big = "x".repeat(600 * 1024)
    b.socket.write(big)
    await until(() => b.received().length === big.length, 15000)
    forward.stop()
  })

  test("the game closing a stream ends that browser connection after its bytes", async () => {
    const host = new EchoHost()
    const { forward } = make(host)
    forward.follow(1)
    await until(() => forward.state.status === "open")
    const b = await browser(forward.address())
    await until(() => host.opened === 1)
    host.ending.add(1)
    b.socket.write("bye")
    await until(() => b.ended())
    assert.equal(b.received(), "bye")
    assert.equal(forward.connectionCount, 0)
    forward.stop()
  })

  test("a stream the host refuses closes only that connection", async () => {
    const host = new EchoHost()
    host.refuseOpen = "No game is being served"
    const { forward } = make(host)
    forward.follow(1)
    await until(() => forward.state.status === "open")
    const b = await browser(forward.address())
    await until(() => b.ended())
    assert.equal(forward.state.status, "open")
    forward.stop()
  })

  test("a failed request loses the forward until Reconnect", async () => {
    const host = new EchoHost()
    const { forward } = make(host)
    forward.follow(1)
    await until(() => forward.state.status === "open")
    const b = await browser(forward.address())
    await until(() => host.opened === 1)
    host.failNext = new Error("Connection closed")
    b.socket.write("hi")
    await until(() => forward.state.status === "lost")
    assert.match(forward.state.message ?? "", /Connection closed/)
    assert.throws(() => forward.address(), /not reachable/)
    await until(() => b.ended())

    assert.equal(forward.reconnect().status, "connecting")
    await until(() => forward.state.status === "open")
    forward.stop()
  })

  test("without a host that carries the game it is lost with the reason, and follow(null) goes idle", () => {
    const { forward, published } = make(null)
    forward.follow(1)
    assert.deepEqual(forward.state, { status: "lost", url: null, message: NoPortClientReason })
    forward.follow(null)
    assert.equal(forward.state.status, "idle")
    assert.equal(published.length, 2)
    assert.throws(() => forward.reconnect(), /No game is being served/)
  })

  test("the same port changes nothing; another starts again", async () => {
    const host = new EchoHost()
    const { forward } = make(host)
    forward.follow(1)
    await until(() => forward.state.status === "open")
    const first = forward.address()
    forward.follow(1)
    assert.equal(forward.address(), first)
    forward.follow(2)
    await until(() => forward.state.status === "open")
    assert.equal(forward.followedPort, 2)
    forward.stop()
  })
})
