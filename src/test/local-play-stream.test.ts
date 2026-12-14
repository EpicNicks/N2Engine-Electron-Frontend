// A local game that streams (Play with a host built with the encoders): the launcher's stream options and ready line,
// the stream's size, the play session reading a real socket that stands in for the child's stream (and falling back
// to frames when the host can't stream), and the page's side with fake decoders.
import { test, describe } from "node:test"
import * as assert from "node:assert/strict"
import * as net from "net"
import * as path from "node:path"
import { signal } from "@preact/signals-core"
import type { PlayStateResponse } from "../protocol/protocol.generated"
import { PlayStreamPacket, PlayStreamParser, encodePlayStreamPacket } from "../protocol/play-stream"
import { InitialPlayState, type PlayState, type RemotePlayPacket } from "../shared/api"
import {
  StreamTokenEnvVariable,
  buildHostArgs,
  parseReadyLine,
  type HostExit,
  type HostProcess,
  type LaunchOptions,
} from "../main/host-launcher"
import { PlaySession, streamRefusal, type PlayConnection } from "../main/play-session"
import { playStreamRequest } from "../main/play-stream-size"
import { LocalPlayStream } from "../renderer/local-play-stream"
import type { VideoSink } from "../renderer/stream-decoder"

const text = (s: string): Uint8Array => new TextEncoder().encode(s)

const configJson = JSON.stringify({
  version: 1,
  codec: "h264",
  width: 2560,
  height: 1440,
  fps: 60,
  bitrateKbps: 22118,
  renderer: "opengl",
  audio: { codec: "opus", sampleRate: 48000, channels: 2 },
})

function videoBody(keyframe: boolean, timestamp: number, data: number[]): Uint8Array {
  const body = new Uint8Array(9 + data.length)
  body[0] = keyframe ? 1 : 0
  new DataView(body.buffer).setBigUint64(1, BigInt(timestamp), true)
  body.set(data, 9)
  return body
}

/** An H.264 keyframe: SPS (baseline, level 3.1), then an IDR slice */
const keyframe = [0, 0, 0, 1, 0x67, 0x42, 0xc0, 0x1f, 0xda, 0, 0, 0, 1, 0x65, 0x88]

async function until(what: string, condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

describe("the launcher's stream options", () => {
  test("a play child is asked to stream with the request; an edit host never is", () => {
    const stream = { codec: "h264" as const, width: 2560, height: 1440, fps: 60, bitrateKbps: 22118 }
    const args = buildHostArgs("proj", { playFile: "snap.scene", stream })
    const at = (flag: string): string => args[args.indexOf(flag) + 1]
    assert.equal(at("--stream-token-env"), StreamTokenEnvVariable)
    assert.equal(at("--stream-codec"), "h264")
    assert.equal(at("--stream-size"), "2560x1440")
    assert.equal(at("--stream-fps"), "60")
    assert.equal(at("--stream-bitrate"), "22118")
    assert.ok(!buildHostArgs("proj", { stream }).includes("--stream-token-env"), "only with --play")
  })

  test("the ready line's stream port", () => {
    assert.deepEqual(parseReadyLine("N2EditorHost ready port=5000 stream=5001"), { port: 5000, stream: 5001 })
    assert.deepEqual(parseReadyLine("N2EditorHost ready port=5000"), { port: 5000 })
    assert.deepEqual(parseReadyLine("N2EditorHost ready port=5000 stream=0"), { port: 5000 }, "no stream, not a bad line")
    assert.deepEqual(parseReadyLine("N2EditorHost ready port=5000 stream=x"), { port: 5000 })
  })

  test("a host's refusal to stream is told apart from other failures", () => {
    assert.equal(
      streamRefusal("N2EditorHost exited with code 1 before it was ready:\nN2EditorHost --stream-token-env: this build has no remote play encoders"),
      "this build has no remote play encoders"
    )
    assert.equal(streamRefusal("N2EditorHost --play: the scene is broken"), null)
  })
})

describe("the stream's size", () => {
  test("Windows streams the screen's device pixels, even, with a bit rate for them", () => {
    assert.deepEqual(playStreamRequest({ width: 1707, height: 960, scaleFactor: 1.5 }, "win32"), {
      codec: "h264",
      width: 2560,
      height: 1440,
      fps: 60,
      bitrateKbps: 22118,
    })
    const odd = playStreamRequest({ width: 1366, height: 767, scaleFactor: 1 }, "win32")
    assert.equal(odd.width % 2, 0)
    assert.equal(odd.height % 2, 0)
  })

  test("a screen past the engine's limit is scaled down, keeping its shape; the bit rate stays in the engine's range", () => {
    const big = playStreamRequest({ width: 7680, height: 4320, scaleFactor: 1 }, "win32")
    assert.deepEqual([big.width, big.height, big.bitrateKbps], [4096, 2304, 50000])
    const small = playStreamRequest({ width: 640, height: 360, scaleFactor: 1 }, "win32")
    assert.equal(small.bitrateKbps, 4000)
  })

  test("elsewhere (a software encoder) it fits 1920x1080, portrait too", () => {
    const wide = playStreamRequest({ width: 2560, height: 1440, scaleFactor: 1 }, "linux")
    assert.deepEqual([wide.width, wide.height], [1920, 1080])
    const tall = playStreamRequest({ width: 1440, height: 2560, scaleFactor: 1 }, "darwin")
    assert.deepEqual([tall.width, tall.height], [1080, 1920])
  })
})

/** The HostProcess surface PlaySession uses, with a stream */
class FakeChild {
  exitInfo: HostExit | null = null
  pid = 9
  lastOutput = ""
  private listeners: Array<(exit: HostExit) => void> = []
  constructor(
    readonly port: number,
    readonly token: string,
    readonly stream: { port: number; token: string } | null,
    private readonly options: LaunchOptions
  ) {}
  get exited(): boolean {
    return this.exitInfo !== null
  }
  get exit(): HostExit | null {
    return this.exitInfo
  }
  onExit(listener: (exit: HostExit) => void): void {
    if (this.exitInfo) listener(this.exitInfo)
    else this.listeners.push(listener)
  }
  kill(): void {
    this.end({ code: null, signal: "SIGTERM" })
  }
  end(exit: HostExit): void {
    if (this.exitInfo) return
    this.exitInfo = exit
    this.listeners.splice(0).forEach((l) => l(exit))
    this.options.onExit?.(exit, this as unknown as HostProcess)
  }
}

class FakeConnection {
  connected = false
  playState: PlayStateResponse = { state: "Playing", frame: 0, time: 0 }
  private closeListeners: Array<() => void> = []
  get isConnected(): boolean {
    return this.connected
  }
  async connect(): Promise<unknown> {
    this.connected = true
    return {}
  }
  disconnect(): void {
    this.close()
  }
  close(): void {
    if (!this.connected) return
    this.connected = false
    this.closeListeners.forEach((l) => l())
  }
  onClose(listener: () => void): void {
    this.closeListeners.push(listener)
  }
  async getPlayState(): Promise<PlayStateResponse> {
    return this.playState
  }
}

/** A loopback server standing in for the child's stream: checks Hello, sends Config, records what the viewer sends */
async function streamServer(token: string, options: { sendConfig?: boolean } = {}) {
  const received: number[] = []
  const sockets: net.Socket[] = []
  let closed = 0
  const server = net.createServer((socket) => {
    sockets.push(socket)
    const parser = new PlayStreamParser()
    socket.on("data", (chunk: Buffer) => {
      for (const { type, body } of parser.push(chunk)) {
        received.push(type)
        if (type === PlayStreamPacket.Hello) {
          assert.equal(new TextDecoder().decode(body), token)
          if (options.sendConfig !== false) socket.write(encodePlayStreamPacket(PlayStreamPacket.Config, text(configJson)))
        }
      }
    })
    socket.on("close", () => closed++)
    socket.on("error", () => {})
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  return {
    port: (server.address() as net.AddressInfo).port,
    received,
    closed: () => closed,
    send: (type: number, body: Uint8Array) => sockets.forEach((s) => s.write(encodePlayStreamPacket(type, body))),
    close: () => {
      sockets.forEach((s) => s.destroy())
      return new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

const Project = path.resolve("proj")
const Snapshot = path.join(Project, ".n2", "play", "Main-1a2b3c4d.scene")
const Request = { codec: "h264" as const, width: 2560, height: 1440, fps: 60, bitrateKbps: 22118 }

function setup(launchChild: (options: LaunchOptions, n: number) => FakeChild, requestTimeoutMs = 2000) {
  const states: PlayState[] = []
  const launches: LaunchOptions[] = []
  const packets: RemotePlayPacket[] = []
  const logs: string[] = []
  const session = new PlaySession({
    editor: { isConnected: true, writePlaySnapshot: async () => Snapshot },
    projectPath: () => Project,
    hostPath: () => "C:\\engine\\N2EditorHost.exe",
    createConnection: () => new FakeConnection() as unknown as PlayConnection,
    publish: (state) => states.push(state),
    launch: async (options) => {
      launches.push(options)
      return launchChild(options, launches.length) as unknown as HostProcess
    },
    removeFile: async () => {},
    stopGraceMs: 30,
    requestTimeoutMs,
    stream: () => Request,
    streamPacket: (packet) => packets.push(packet),
    log: (message) => logs.push(message),
  })
  return { session, states, launches, packets, logs }
}

describe("PlaySession with a stream", () => {
  test("the child is asked to stream; the game is live once the stream's config came, and its packets go to the page", async () => {
    const server = await streamServer("stream-token")
    const t = setup((options, n) => new FakeChild(6000 + n, `token-${n}`, { port: server.port, token: "stream-token" }, options))
    try {
      await t.session.start()
      assert.deepEqual(t.launches[0].stream, Request)
      assert.equal(t.session.state.status, "playing")
      assert.equal(t.session.state.stream?.codec, "h264")
      assert.equal(t.session.state.stream?.width, 2560)
      assert.ok(t.session.streaming)
      assert.ok(!t.states.some((s) => s.status === "starting" && s.stream), "no stream before the game is live")

      server.send(PlayStreamPacket.Video, videoBody(true, 1000, keyframe))
      await until("the picture", () => t.packets.length === 1)
      assert.equal(t.packets[0].kind, "video")
      assert.equal(t.packets[0].id, t.session.state.launch)

      t.session.requestKeyframe()
      await until("the keyframe request", () => server.received.includes(PlayStreamPacket.KeyframeRequest))

      await t.session.stop()
      await until("the stream closing", () => server.closed() === 1)
      assert.equal(t.session.state.stream, undefined, "a stopped game has no stream")
      assert.ok(!t.session.streaming)
    } finally {
      await server.close()
    }
  })

  test("a host that can't stream is launched again without it, and not asked again", async () => {
    const t = setup((options, n) => {
      if (options.stream) throw new Error("N2EditorHost exited with code 1 before it was ready:\nN2EditorHost --stream-token-env: this build has no remote play encoders")
      return new FakeChild(6000 + n, `token-${n}`, null, options)
    })
    await t.session.start()
    assert.equal(t.launches.length, 2)
    assert.ok(t.launches[0].stream)
    assert.equal(t.launches[1].stream, undefined)
    assert.equal(t.session.state.status, "playing")
    assert.equal(t.session.state.stream, undefined)
    assert.ok(t.logs.some((l) => l.includes("no remote play encoders")))

    await t.session.stop()
    await t.session.start()
    assert.equal(t.launches.length, 3)
    assert.equal(t.launches[2].stream, undefined, "the same host isn't asked to stream again")
  })

  test("another launch failure is not retried", async () => {
    const t = setup(() => {
      throw new Error("N2EditorHost --play: the scene is broken")
    })
    await assert.rejects(t.session.start(), /the scene is broken/)
    assert.equal(t.launches.length, 1)
    assert.equal(t.session.state.status, "failed")
  })

  test("a host that prints no stream port is drawn frame by frame", async () => {
    const t = setup((options, n) => new FakeChild(6000 + n, `token-${n}`, null, options))
    await t.session.start()
    assert.equal(t.session.state.status, "playing")
    assert.equal(t.session.state.stream, undefined)
    assert.ok(!t.session.streaming)
  })

  test("a stream that sends no config in time: the game is drawn frame by frame", async () => {
    const server = await streamServer("stream-token", { sendConfig: false })
    const t = setup((options, n) => new FakeChild(6000 + n, `token-${n}`, { port: server.port, token: "stream-token" }, options), 100)
    try {
      await t.session.start()
      assert.equal(t.session.state.status, "playing")
      assert.equal(t.session.state.stream, undefined)
      assert.ok(!t.session.streaming)
    } finally {
      await server.close()
    }
  })
})

describe("LocalPlayStream", () => {
  function page() {
    const state = signal<PlayState>(InitialPlayState)
    const muted = signal(false)
    let onPacket: (packet: RemotePlayPacket) => void = () => {}
    const decoded: number[] = []
    const errors: string[] = []
    let keyframeRequests = 0
    let decoders = 0
    const stream = new LocalPlayStream({
      api: {
        onStreamPacket: (listener) => (onPacket = listener),
        requestKeyframe: async () => {
          keyframeRequests++
        },
      },
      state,
      muted,
      createVideo: (_codec, _config, output): VideoSink => {
        decoders++
        return {
          backlog: 0,
          decode: (packet) => {
            decoded.push(packet.timestamp)
            output({ close: () => {} })
          },
          close: () => {},
        }
      },
      createAudio: () => ({ decode: () => {}, setMuted: () => {}, close: () => {} }),
      onError: (what) => errors.push(what),
    })
    return {
      stream,
      state,
      send: (packet: RemotePlayPacket) => onPacket(packet),
      decoded,
      errors,
      keyframeRequests: () => keyframeRequests,
      decoders: () => decoders,
    }
  }
  const config = JSON.parse(configJson) as { codec: string; width: number; height: number }
  const streamConfig = { ...config, fps: 60, bitrateKbps: 22118, renderer: "opengl", audio: { sampleRate: 48000, channels: 2 } }

  test("a live game with a stream is decoded and drawn; a state pushed again keeps the decoder", () => {
    const p = page()
    const drawn: number[] = []
    p.stream.attach(() => drawn.push(1))
    assert.equal(p.stream.streamed.value, false)
    p.state.value = { ...InitialPlayState, status: "playing", launch: 4, stream: streamConfig }
    assert.equal(p.stream.streamed.value, true)
    p.send({ kind: "video", id: 4, keyframe: true, timestamp: 1, data: Uint8Array.from(keyframe) })
    p.state.value = { ...p.state.value, frame: 30, stream: { ...streamConfig } }
    p.send({ kind: "video", id: 4, keyframe: false, timestamp: 2, data: Uint8Array.of(0, 0, 1, 0x41) })
    assert.deepEqual(p.decoded, [1, 2])
    assert.equal(drawn.length, 2)
    assert.equal(p.decoders(), 1)
  })

  test("packets of another game, or with no stream, are dropped; a picture that isn't a keyframe asks for one", () => {
    const p = page()
    p.send({ kind: "video", id: 1, keyframe: true, timestamp: 1, data: Uint8Array.from(keyframe) })
    p.state.value = { ...InitialPlayState, status: "playing", launch: 2, stream: streamConfig }
    p.send({ kind: "video", id: 1, keyframe: true, timestamp: 2, data: Uint8Array.from(keyframe) })
    assert.deepEqual(p.decoded, [])
    p.send({ kind: "video", id: 2, keyframe: false, timestamp: 3, data: Uint8Array.of(0, 0, 1, 0x41) })
    assert.deepEqual(p.decoded, [])
    assert.equal(p.keyframeRequests(), 1)
    p.state.value = { ...InitialPlayState, status: "stopped", launch: 2 }
    assert.equal(p.stream.streamed.value, false)
  })
})
