// Remote Play (frontend #105): the stream's wire, the main process's session (a fake host, and a real socket standing
// in for the play child) and the page's player with fake decoders.
import { test, describe } from "node:test"
import * as assert from "node:assert/strict"
import * as net from "net"
import {
  PlayStreamPacket,
  PlayStreamParser,
  encodePlayStreamPacket,
  h264CodecString,
  parsePlayStreamConfig,
  parsePlayStreamVideo,
} from "../protocol/play-stream"
import { DefaultRemotePlaySettings, checkRemotePlaySettings } from "../protocol/remote-play"
import type { RemotePlayInfo } from "../protocol/protocol.generated"
import { RemotePlaySession, type RemotePlayClient } from "../main/remote-play"
import { MaxVideoFailures, RemotePlayController, type VideoSink } from "../renderer/remote-play-controller"
import {
  InitialRemotePlayState,
  type RemotePlayApi,
  type RemotePlayPacket,
  type RemotePlayState,
} from "../shared/api"

const text = (s: string): Uint8Array => new TextEncoder().encode(s)

const configJson = JSON.stringify({
  version: 1,
  codec: "vp9",
  width: 960,
  height: 540,
  fps: 30,
  bitrateKbps: 3000,
  renderer: "vulkan",
  audio: { codec: "opus", sampleRate: 48000, channels: 2 },
})

/** A Video body: flags, an 8-byte timestamp, the data */
function videoBody(keyframe: boolean, timestamp: number, data: number[]): Uint8Array {
  const body = new Uint8Array(9 + data.length)
  body[0] = keyframe ? 1 : 0
  new DataView(body.buffer).setBigUint64(1, BigInt(timestamp), true)
  body.set(data, 9)
  return body
}

async function until(what: string, condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

describe("the stream's wire", () => {
  test("packets come out whole however the bytes arrive", () => {
    const bytes = Buffer.concat([
      encodePlayStreamPacket(PlayStreamPacket.Config, text(configJson)),
      encodePlayStreamPacket(PlayStreamPacket.Video, videoBody(true, 1234, [7, 8])),
    ])
    const parser = new PlayStreamParser()
    const packets = [...bytes].flatMap((byte) => parser.push(Uint8Array.of(byte)))
    assert.deepEqual(packets.map((p) => p.type), [PlayStreamPacket.Config, PlayStreamPacket.Video])
    assert.equal(parsePlayStreamConfig(packets[0].body).audio?.channels, 2)
    const video = parsePlayStreamVideo(packets[1].body)
    assert.deepEqual([video.keyframe, video.timestamp, [...video.data]], [true, 1234, [7, 8]])
  })

  test("a length no packet has is refused", () => {
    assert.throws(() => new PlayStreamParser().push(Uint8Array.of(0, 0, 0, 0, 1)), /packet of 0 bytes/)
    assert.throws(() => new PlayStreamParser().push(Uint8Array.of(255, 255, 255, 255)), /packet of/)
  })

  test("H.264's codec string comes from the sequence parameter set", () => {
    assert.equal(h264CodecString(Uint8Array.of(0, 0, 0, 1, 0x67, 0x42, 0xc0, 0x1f, 0xda)), "avc1.42c01f")
    assert.equal(h264CodecString(Uint8Array.of(0, 0, 0, 1, 0x41, 1, 2, 3, 4)), null)
  })

  test("only the offered settings pass", () => {
    assert.deepEqual(checkRemotePlaySettings({ ...DefaultRemotePlaySettings, extra: 1 }), DefaultRemotePlaySettings)
    assert.throws(() => checkRemotePlaySettings({ ...DefaultRemotePlaySettings, codec: "vp8" }), /codec/)
    assert.throws(() => checkRemotePlaySettings({ ...DefaultRemotePlaySettings, width: 640 }), /size/)
  })
})

const answer = (patch: Partial<RemotePlayInfo>): RemotePlayInfo => ({
  allowed: true,
  gate: "open",
  reason: "",
  ok: true,
  status: "idle",
  ...patch,
})

/** The play child's port: records what the viewer sends and answers its Hello with the Config */
async function fakeChild() {
  const received: Array<{ type: number; body: string }> = []
  let viewer: net.Socket | null = null
  const server = net.createServer((socket) => {
    viewer = socket
    const parser = new PlayStreamParser()
    socket.on("data", (chunk: Buffer) => {
      for (const { type, body } of parser.push(chunk)) {
        received.push({ type, body: new TextDecoder().decode(body) })
        if (type === PlayStreamPacket.Hello) socket.write(encodePlayStreamPacket(PlayStreamPacket.Config, text(configJson)))
      }
    })
    socket.on("error", () => undefined)
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const port = (server.address() as net.AddressInfo).port
  return {
    port,
    received,
    send: (type: number, body: Uint8Array) => viewer?.write(encodePlayStreamPacket(type, body)),
    drop: () => viewer?.destroy(),
    close: () => {
      viewer?.destroy()
      server.close()
    },
  }
}

function sessionOver(port: number, answers: { start?: RemotePlayInfo; polls?: RemotePlayInfo[] } = {}) {
  const calls: string[] = []
  const states: RemotePlayState[] = []
  const packets: RemotePlayPacket[] = []
  const polls = answers.polls ?? [answer({ status: "running", port: 4000, token: "secret", renderer: "vulkan" })]
  const client: RemotePlayClient = {
    remotePlayStart: async () => {
      calls.push("start")
      return answers.start ?? answer({ status: "starting" })
    },
    remotePlayStop: async () => {
      calls.push("stop")
      return answer({})
    },
    getRemotePlay: async () => (polls.length > 1 ? polls.shift()! : polls[0]),
  }
  const followed: Array<number | null> = []
  const session: RemotePlaySession = new RemotePlaySession({
    client: () => client,
    forward: () => ({
      follow: (remote) => {
        followed.push(remote)
        // The forward's local port is the fake child's
        setImmediate(() => session.forwardChanged({ status: "open", url: `http://127.0.0.1:${port}/`, message: null }))
      },
      stop: () => followed.push(null),
    }),
    publish: (state) => states.push(state),
    packet: (packet) => packets.push(packet),
    pollMs: 1,
  })
  return { session, calls, states, packets, followed }
}

describe("RemotePlaySession", () => {
  test("starts, says Hello with the token, passes pictures on, sends input, stops", async () => {
    const child = await fakeChild()
    const { session, calls, states, packets, followed } = sessionOver(child.port)
    try {
      await session.start(DefaultRemotePlaySettings)
      await until("the picture's config", () => session.state.status === "playing")
      assert.equal(followed[0], 4000)
      assert.deepEqual(child.received[0], { type: PlayStreamPacket.Hello, body: "secret" })
      assert.ok(!JSON.stringify(states).includes("secret"), "the token never reaches the page")

      child.send(PlayStreamPacket.Video, videoBody(true, 5, [1]))
      await until("the picture", () => packets.length === 1)
      assert.equal(packets[0].kind, "video")

      session.input([{ type: "key", key: "W", down: true }])
      session.requestKeyframe()
      await until("the input", () => child.received.length === 3)
      assert.deepEqual(JSON.parse(child.received[1].body), [{ type: "key", key: "W", down: true }])
      assert.equal(child.received[2].type, PlayStreamPacket.KeyframeRequest)

      session.stop()
      assert.equal(session.state.status, "idle")
      assert.deepEqual(calls, ["start", "stop"])
      assert.equal(followed[followed.length - 1], null)
    } finally {
      child.close()
    }
  })

  test("a refusal says the host's reason and leaves nothing running", async () => {
    const { session, calls } = sessionOver(1, { start: answer({ ok: false, error: "No Vulkan, no software" }) })
    await assert.rejects(session.start(DefaultRemotePlaySettings), /No Vulkan/)
    assert.equal(session.state.status, "failed")
    assert.deepEqual(calls, ["start", "stop"])
  })

  test("a stream that closes ends the play, failed when the host says why", async () => {
    for (const error of [undefined, "The game crashed"]) {
      const child = await fakeChild()
      const running = answer({ status: "running", port: 4000, token: "t" })
      const { session } = sessionOver(child.port, { polls: [running, answer({ status: "ended", error })] })
      try {
        await session.start(DefaultRemotePlaySettings)
        await until("playing", () => session.state.status === "playing")
        child.drop()
        await until("the end", () => !session.active)
        assert.equal(session.state.status, error ? "failed" : "ended")
      } finally {
        child.close()
      }
    }
  })
})

/** A page-side api the test drives */
function fakeApi() {
  let onState: (state: RemotePlayState) => void = () => undefined
  let onPacket: (packet: RemotePlayPacket) => void = () => undefined
  const calls: string[] = []
  const api: RemotePlayApi = {
    state: () => InitialRemotePlayState,
    onStateChange: (listener) => (onState = listener),
    onPacket: (listener) => (onPacket = listener),
    availability: async () => ({ available: true, reason: null }),
    start: async () => void calls.push("start"),
    stop: async () => void calls.push("stop"),
    sendInput: async () => undefined,
    requestKeyframe: async () => void calls.push("keyframe"),
  }
  return { api, calls, state: (s: RemotePlayState) => onState(s), packet: (p: RemotePlayPacket) => onPacket(p) }
}

const playing: RemotePlayState = {
  ...InitialRemotePlayState,
  status: "playing",
  id: 1,
  config: parsePlayStreamConfig(text(configJson)),
}

const video = (keyframe: boolean): RemotePlayPacket => ({ kind: "video", id: 1, keyframe, timestamp: 0, data: Uint8Array.of(1) })

describe("RemotePlayController", () => {
  function build(failing = false) {
    const fake = fakeApi()
    const decoded: boolean[] = []
    const errors: string[] = []
    let backlog = 0
    let created = 0
    const controller = new RemotePlayController({
      api: fake.api,
      createVideo: (): VideoSink => {
        created++
        return {
          get backlog() {
            return backlog
          },
          decode: (p) => {
            if (failing) throw new Error("unsupported")
            decoded.push(p.keyframe)
          },
          close: () => undefined,
        }
      },
      createAudio: () => ({ decode: () => undefined, setMuted: () => undefined, close: () => undefined }),
      onError: (what) => errors.push(what),
    })
    fake.state(playing)
    return { controller, fake, decoded, errors, created: () => created, setBacklog: (n: number) => (backlog = n) }
  }

  test("decoding starts at a keyframe, and starts over when it falls behind", () => {
    const { fake, decoded, created, setBacklog } = build()
    fake.packet(video(false))
    fake.packet(video(false))
    assert.deepEqual(decoded, [])
    assert.deepEqual(fake.calls, ["keyframe"], "asked once")
    fake.packet(video(true))
    fake.packet(video(false))
    assert.deepEqual(decoded, [true, false])
    setBacklog(100)
    fake.packet(video(false))
    assert.equal(created(), 1)
    assert.deepEqual(fake.calls, ["keyframe", "keyframe"])
  })

  test("a codec this computer cannot decode stops the play after a few tries", () => {
    const { fake, errors } = build(true)
    for (let i = 0; i < MaxVideoFailures; i++) fake.packet(video(true))
    assert.equal(errors.length, 1)
    assert.equal(fake.calls.filter((c) => c === "stop").length, 1)
  })

  test("a packet of an older game is dropped", () => {
    const { fake, created } = build()
    fake.packet({ ...video(true), id: 0 })
    assert.equal(created(), 0)
  })
})
