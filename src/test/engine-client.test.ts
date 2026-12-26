import { test, describe } from "node:test"
import * as assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import * as net from "node:net"
import {
  DefaultClientName,
  EngineClient,
  EngineError,
  HelloError,
  HelloTimeoutMilliseconds,
  isDenialCode,
  MaxPayloadBytesBeforeHello,
  MaxRequestPayloadBytes,
  ShutdownGraceMilliseconds,
} from "../protocol/engine-client"
import {
  CommandType,
  HelloRequest,
  PROTOCOL_VERSION,
  ResponseType,
  ServerInfoResponse,
  decodeAddComponentRequest,
  decodeBeginEditGroupRequest,
  decodeCreateEntityExRequest,
  decodeDuplicateEntityRequest,
  decodeGetComponentRequest,
  decodeGetEntityRequest,
  decodeGetLuaFieldsRequest,
  decodeHelloRequest,
  encodeHelloRequest,
  decodeNewSceneRequest,
  decodeGetEntityBoundsRequest,
  decodeOpenSceneRequest,
  decodePickEntityRequest,
  decodePickEntitiesRequest,
  encodePickResultsResponse,
  decodeRenderFrameIfChangedRequest,
  decodeSetEditorCameraRequest,
  decodeSaveSceneToFileRequest,
  decodeRemoveComponentRequest,
  decodeSetComponentFieldsRequest,
  decodeSetEntityParentRequest,
  decodeSetEntityPropertiesRequest,
  decodeSetLocalTransformRequest,
  decodeSetProjectSettingsRequest,
  decodeSetStartupSceneRequest,
  encodeAutosaveResponse,
  encodeBoundsResponse,
  encodePickResultResponse,
  encodeComponentAddedResponse,
  encodeComponentDataResponse,
  encodeComponentTypesResponse,
  encodeEditResultResponse,
  encodeEditorCameraResponse,
  encodeEntityCreatedResponse,
  encodeFrameUpdateResponse,
  encodeEntityDataResponse,
  encodeErrorCodedResponse,
  encodeErrorResponse,
  encodeHierarchyResponse,
  encodeHistoryResponse,
  encodeLuaFieldsResponse,
  encodeOkResponse,
  encodeProjectInfoResponse,
  encodeSceneInfoResponse,
  encodeFrame,
  encodeServerInfoResponse,
} from "../protocol/protocol.generated"

const serverInfo = (protocolVersion: string = PROTOCOL_VERSION): ServerInfoResponse => ({
  protocolVersion,
  engineVersion: "0.9.0",
  capabilities: [],
  projectLoaded: true,
  readOnly: false,
  user: "",
  role: "",
})

/** The host's answer to a Hello: a whole response frame, or null for none */
type HelloAnswer = (hello: HelloRequest) => Buffer | null

const acceptHello: HelloAnswer = () =>
  Buffer.from(encodeFrame(ResponseType.ServerInfo, encodeServerInfoResponse(serverInfo())))

// Enough of a net.Socket for EngineClient: data, error and close events, write, end and destroy. It answers Hello
// itself (on the next turn, with answerHello), so written holds only what the client sent after it.
class FakeSocket extends EventEmitter {
  destroyed = false
  ended = false
  written: Buffer[] = []
  hellos: HelloRequest[] = []
  /** The raw payloads of the Hellos, to check what is on the wire */
  helloPayloads: Buffer[] = []

  constructor(private readonly answerHello: HelloAnswer) {
    super()
  }

  end(): this {
    this.ended = true
    return this
  }

  write(data: Uint8Array): boolean {
    if (data[0] === CommandType.Hello && this.hellos.length === 0) {
      const hello = decodeHelloRequest(data.subarray(5))
      this.hellos.push(hello)
      this.helloPayloads.push(Buffer.from(data.subarray(5)))
      const answer = this.answerHello(hello)
      if (answer) setImmediate(() => this.emit("data", answer))
      return true
    }
    this.written.push(Buffer.from(data))
    return true
  }

  destroy(): this {
    if (!this.destroyed) {
      this.destroyed = true
      // Like a real socket, close arrives asynchronously, so it can land after a reconnect
      setImmediate(() => this.emit("close"))
    }
    return this
  }
}

/**
 * A client whose sockets connect on the next turn (or never when autoConnect is false), and whose host answers
 * Hello with answerHello
 */
function connectFake(
  autoConnect: boolean = true,
  answerHello: HelloAnswer = acceptHello
): { client: EngineClient; sockets: FakeSocket[] } {
  const sockets: FakeSocket[] = []
  const client = new EngineClient((_options, onConnect) => {
    const socket = new FakeSocket(answerHello)
    sockets.push(socket)
    if (autoConnect) setImmediate(onConnect)
    return socket as unknown as net.Socket
  })
  return { client, sockets }
}

// A CameraPosition response (0x03): three float32s
function cameraPositionResponse(x: number, y: number, z: number): Buffer {
  const response = Buffer.alloc(5 + 12)
  response.writeUInt8(0x03, 0)
  response.writeUInt32LE(12, 1)
  response.writeFloatLE(x, 5)
  response.writeFloatLE(y, 9)
  response.writeFloatLE(z, 13)
  return response
}

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

/** Waits (a turn at a time) until done() holds; fails rather than hanging when it doesn't within maxTurns */
async function until(done: () => boolean, maxTurns: number = 100): Promise<void> {
  for (let turn = 0; !done(); turn++) {
    if (turn === maxTurns) assert.fail(`still waiting after ${maxTurns} turns`)
    await tick()
  }
}

/** Until the client has said Hello on its socket'th connection */
const saidHello =
  (sockets: FakeSocket[], socket: number = 0) =>
  () =>
    sockets.length > socket && sockets[socket].hellos.length > 0

describe("EngineClient reconnects", () => {
  test("a partial response from a dropped connection doesn't corrupt the next one", async () => {
    const { client, sockets } = connectFake()
    await client.connect()

    const first = client.getCameraPosition()
    sockets[0].emit("data", cameraPositionResponse(9, 9, 9).subarray(0, 7)) // cut off mid-response
    sockets[0].destroy()
    await assert.rejects(first, /Connection closed/)

    await client.connect()
    const second = client.getCameraPosition()
    sockets[1].emit("data", cameraPositionResponse(1, 2, 3))
    assert.deepEqual(await second, { x: 1, y: 2, z: 3 })
  })

  test("the old socket's late close doesn't touch the new connection", async () => {
    const { client, sockets } = connectFake()
    await client.connect()

    const stale = client.getCameraPosition()
    sockets[0].emit("data", cameraPositionResponse(9, 9, 9).subarray(0, 3))

    // Reconnect before the first socket's close event has fired
    const reconnected = client.connect()
    await assert.rejects(stale, /Reconnected/)
    await reconnected
    const pending = client.getCameraPosition()
    await tick() // the old socket's close fires now
    await tick()

    assert.equal(client.isConnected, true)
    sockets[1].emit("data", cameraPositionResponse(4, 5, 6))
    assert.deepEqual(await pending, { x: 4, y: 5, z: 6 })

    // And the old socket's data is ignored
    sockets[0].emit("data", cameraPositionResponse(7, 7, 7))
    const next = client.getCameraPosition()
    sockets[1].emit("data", cameraPositionResponse(1, 1, 1))
    assert.deepEqual(await next, { x: 1, y: 1, z: 1 })
  })

  test("disconnect rejects pending requests", async () => {
    const { client } = connectFake()
    await client.connect()

    const pending = client.getCameraPosition()
    client.disconnect()
    await assert.rejects(pending, /Disconnected/)
    assert.equal(client.isConnected, false)
  })
})

function frame(type: number, payload: Buffer = Buffer.alloc(0)): Buffer {
  return Buffer.from(encodeFrame(type, payload))
}

describe("EngineClient requests", () => {
  test("responses are matched to requests in order, even when they arrive in one chunk", async () => {
    const { client, sockets } = connectFake()
    await client.connect()

    const first = client.getCameraPosition()
    const second = client.rescanAssets()
    const third = client.getCameraPosition()
    sockets[0].emit(
      "data",
      Buffer.concat([cameraPositionResponse(1, 2, 3), frame(0x00), cameraPositionResponse(4, 5, 6)])
    )

    assert.deepEqual(await first, { x: 1, y: 2, z: 3 })
    await second
    assert.deepEqual(await third, { x: 4, y: 5, z: 6 })
  })

  test("a request goes out as one frame: type, length, payload", async () => {
    const { client, sockets } = connectFake()
    await client.connect()

    const pending = client.setViewportSize(16, 9)
    assert.deepEqual([...sockets[0].written[0]], [0x02, 8, 0, 0, 0, 16, 0, 0, 0, 9, 0, 0, 0])
    sockets[0].emit("data", frame(0x00))
    await pending
  })

  test("an Error response rejects with the server's message", async () => {
    const { client, sockets } = connectFake()
    await client.connect()

    const pending = client.renderFrame()
    sockets[0].emit("data", frame(0x01, Buffer.from("No renderer", "utf-8")))
    await assert.rejects(pending, (e: Error) => e instanceof EngineError && e.message === "No renderer")
  })

  test("GetAudio's 'No audio stream' error is null, not a failure", async () => {
    const { client, sockets } = connectFake()
    await client.connect()

    const pending = client.getAudio()
    sockets[0].emit("data", frame(0x01, Buffer.from("No audio stream: not on a loopback device", "utf-8")))
    assert.equal(await pending, null)
  })

  test("an unexpected response type is an error", async () => {
    const { client, sockets } = connectFake()
    await client.connect()

    const pending = client.getCameraPosition()
    sockets[0].emit("data", frame(0x00))
    await assert.rejects(pending, /GetCameraPosition: expected response type 3, got 0/)
  })

  test("event frames (0xC0+) go to the event listener and don't consume a pending request", async () => {
    const { client, sockets } = connectFake()
    await client.connect()
    const events: number[] = []
    client.onEvent((f) => events.push(f.type))

    const pending = client.getCameraPosition()
    sockets[0].emit("data", Buffer.concat([frame(0xc0, Buffer.from("{}")), cameraPositionResponse(7, 8, 9)]))
    assert.deepEqual(await pending, { x: 7, y: 8, z: 9 })
    assert.deepEqual(events, [0xc0])
  })

  test("requests without a connection fail immediately", async () => {
    const { client } = connectFake()
    await assert.rejects(client.getCameraPosition(), /Not connected/)
  })

  test("the server closing the connection rejects pending requests and notifies close listeners", async () => {
    const { client, sockets } = connectFake()
    await client.connect()
    let closes = 0
    client.onClose(() => closes++)

    const pending = client.getCameraPosition()
    sockets[0].destroy()
    await assert.rejects(pending, /Connection closed/)
    assert.equal(closes, 1)
    assert.equal(client.isConnected, false)
  })

  test("a frame over the size limit closes the connection", async () => {
    const { client, sockets } = connectFake()
    await client.connect()

    const pending = client.renderFrame()
    const header = Buffer.alloc(5)
    header.writeUInt8(0x02, 0)
    header.writeUInt32LE(0xffffffff, 1)
    sockets[0].emit("data", header)
    await assert.rejects(pending, /claims 4294967295 payload bytes/)
    assert.equal(client.isConnected, false)
  })
})

describe("EngineClient connect always settles", () => {
  test("close() while connecting rejects the connect", async () => {
    const { client } = connectFake(false)
    const connecting = client.connect()
    client.close()
    await assert.rejects(connecting, /Disconnected/)
    assert.equal(client.isConnected, false)
  })

  test("a second connect() while the first is connecting rejects the first", async () => {
    const { client, sockets } = connectFake(false)
    const first = client.connect()
    const second = client.connect()
    await assert.rejects(first, /Reconnected/)
    assert.equal(sockets[0].destroyed, true)
    // The second socket never connects; closing it settles that connect too
    sockets[1].destroy()
    await assert.rejects(second, /Connection closed before it opened/)
  })

  test("a socket that closes before connecting, with no error, rejects the connect", async () => {
    const { client, sockets } = connectFake(false)
    const connecting = client.connect()
    sockets[0].destroy()
    await assert.rejects(connecting, /Connection closed before it opened/)
  })
})

describe("EngineClient disconnect", () => {
  test("writes Shutdown and ends the socket, destroying it on the reply", async () => {
    const { client, sockets } = connectFake()
    await client.connect()
    const pending = client.getCameraPosition()

    client.disconnect()
    await assert.rejects(pending, /Disconnected/)
    assert.equal(client.isConnected, false)
    const socket = sockets[0]
    assert.deepEqual([...socket.written[socket.written.length - 1]], [0xff, 0, 0, 0, 0])
    assert.equal(socket.ended, true)
    assert.equal(socket.destroyed, false, "not destroyed before the Shutdown reply")

    socket.emit("data", frame(0x00))
    assert.equal(socket.destroyed, true)
  })

  test("destroys the socket after the grace period when no reply comes", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] })
    const { client, sockets } = connectFake()
    const connecting = client.connect()
    // setImmediate isn't mocked, so the fake socket still connects
    await connecting
    client.disconnect()
    assert.equal(sockets[0].destroyed, false)
    t.mock.timers.tick(ShutdownGraceMilliseconds)
    assert.equal(sockets[0].destroyed, true)
  })
})

describe("EngineClient request limits", () => {
  test("a payload over the engine's limit is refused without desyncing the queue", async () => {
    const { client, sockets } = connectFake()
    await client.connect()

    await assert.rejects(client.sendRaw(0x21, new Uint8Array(MaxRequestPayloadBytes + 1)), /payload too large/)
    assert.equal(sockets[0].written.length, 0)
    const next = client.getCameraPosition()
    sockets[0].emit("data", cameraPositionResponse(1, 2, 3))
    assert.deepEqual(await next, { x: 1, y: 2, z: 3 })
  })
})

describe("EngineClient Hello", () => {
  test("connect says Hello first, with this editor's protocol version, and resolves with ServerInfo", async () => {
    const { client, sockets } = connectFake()
    const info = await client.connect()

    assert.deepEqual(sockets[0].hellos, [
      { clientName: DefaultClientName, protocolVersion: PROTOCOL_VERSION, token: "", errorCodes: true, user: "", yield: false },
    ])
    assert.deepEqual(info, serverInfo())
    assert.deepEqual(client.serverInfo, serverInfo())
    assert.equal(client.isConnected, true)
  })

  test("the token and client name are sent in Hello", async () => {
    const { client, sockets } = connectFake()
    await client.connect("localhost", 9999, { token: "the-access-token", clientName: "Test" })
    assert.deepEqual(sockets[0].hellos, [
      { clientName: "Test", protocolVersion: PROTOCOL_VERSION, token: "the-access-token", errorCodes: true, user: "", yield: false },
    ])
  })

  test("the user is sent in Hello when the options carry one", async () => {
    const { client, sockets } = connectFake()
    await client.connect("localhost", 9999, { token: "t", user: "alice" })
    assert.equal(sockets[0].hellos[0].user, "alice")
    assert.equal(sockets[0].hellos[0].token, "t")
  })

  test("without a user, Hello's payload ends after errorCodes, as a 1.11 host's does", async () => {
    const { client, sockets } = connectFake()
    await client.connect("localhost", 9999, { token: "t" })
    const request = { clientName: DefaultClientName, protocolVersion: PROTOCOL_VERSION, token: "t", errorCodes: true, user: "", yield: false }
    const full = encodeHelloRequest(request)
    const sent = sockets[0].helloPayloads[0]
    assert.equal(sent.length, full.length - 5)
    assert.deepEqual(Uint8Array.from(sent), Uint8Array.from(full.subarray(0, full.length - 5)))
    assert.equal(sockets[0].hellos[0].user, "")
  })

  test("with a user and no yield, Hello's payload ends after the user (nothing a 1.12 host does not know)", async () => {
    const { client, sockets } = connectFake()
    await client.connect("localhost", 9999, { token: "t", user: "alice" })
    const full = encodeHelloRequest({ clientName: DefaultClientName, protocolVersion: PROTOCOL_VERSION, token: "t", errorCodes: true, user: "alice", yield: false })
    assert.deepEqual(Uint8Array.from(sockets[0].helloPayloads[0]), Uint8Array.from(full.subarray(0, full.length - 1)))
    assert.equal(sockets[0].hellos[0].yield, false)
  })

  test("yield: true is sent as the trailing field, after errorCodes and the user (protocol 1.22)", async () => {
    const { client, sockets } = connectFake()
    await client.connect("localhost", 9999, { token: "t", yield: true })
    const full = encodeHelloRequest({ clientName: DefaultClientName, protocolVersion: PROTOCOL_VERSION, token: "t", errorCodes: true, user: "", yield: true })
    assert.deepEqual(Uint8Array.from(sockets[0].helloPayloads[0]), Uint8Array.from(full))
    assert.equal(sockets[0].hellos[0].yield, true)
    assert.equal(sockets[0].hellos[0].user, "")
    assert.equal(sockets[0].hellos[0].errorCodes, true)
  })

  test("a blank user is no user", async () => {
    const { client, sockets } = connectFake()
    await client.connect("localhost", 9999, { user: "" })
    assert.equal(sockets[0].helloPayloads[0].length, encodeHelloRequest({ clientName: DefaultClientName, protocolVersion: PROTOCOL_VERSION, token: "", errorCodes: true, user: "", yield: false }).length - 5)
  })

  test("nothing else is sent, and the client isn't connected, until Hello succeeds", async () => {
    const { client, sockets } = connectFake(true, () => null)
    const connecting = client.connect()
    await until(saidHello(sockets))

    assert.equal(client.isConnected, false)
    assert.equal(client.serverInfo, null)
    await assert.rejects(client.getCameraPosition(), /Hello hasn't completed/)
    assert.equal(sockets[0].written.length, 0)

    sockets[0].emit("data", acceptHello(sockets[0].hellos[0]))
    await connecting
    assert.equal(client.isConnected, true)
  })

  test("a refused Hello rejects connect with the host's message and closes the connection", async () => {
    const refuse: HelloAnswer = () =>
      Buffer.from(encodeFrame(ResponseType.Error, encodeErrorResponse({ message: "Invalid access token" })))
    const { client, sockets } = connectFake(true, refuse)
    let closes = 0
    client.onClose(() => closes++)

    await assert.rejects(
      client.connect("localhost", 9999, { token: "wrong" }),
      (e: Error) => e instanceof HelloError && /refused Hello: Invalid access token/.test(e.message)
    )
    assert.equal(sockets[0].destroyed, true)
    assert.equal(client.isConnected, false)
    assert.equal(client.serverInfo, null)
    assert.equal(closes, 1)
    await assert.rejects(client.getCameraPosition(), /Not connected/)
  })

  test("a host with a different major protocol version is refused", async () => {
    const major = Number(PROTOCOL_VERSION.split(".")[0])
    const { client, sockets } = connectFake(true, () =>
      Buffer.from(encodeFrame(ResponseType.ServerInfo, encodeServerInfoResponse(serverInfo(`${major + 1}.0.0`))))
    )
    await assert.rejects(client.connect(), (e: Error) => e instanceof HelloError && /major versions/.test(e.message))
    assert.equal(sockets[0].destroyed, true)
    assert.equal(client.isConnected, false)
  })

  test("an answer that isn't ServerInfo or Error fails Hello", async () => {
    const { client, sockets } = connectFake(true, () => Buffer.from(encodeFrame(ResponseType.Ok, new Uint8Array(0))))
    await assert.rejects(client.connect(), /Hello: expected response type 11, got 0/)
    assert.equal(sockets[0].destroyed, true)
  })

  test("no answer within the Hello timeout fails Hello and closes the connection", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] })
    const { client, sockets } = connectFake(true, () => null)
    const connecting = client.connect()
    // setImmediate isn't mocked, so the fake socket still connects
    await until(saidHello(sockets))

    t.mock.timers.tick(HelloTimeoutMilliseconds - 1)
    assert.equal(sockets[0].destroyed, false)
    t.mock.timers.tick(1)
    await assert.rejects(connecting, (e: Error) => e instanceof HelloError && /didn't answer Hello/.test(e.message))
    assert.equal(sockets[0].destroyed, true)
  })

  test("a Hello over the host's pre-Hello payload limit is refused without being sent", async () => {
    const { client, sockets } = connectFake()
    await assert.rejects(
      client.connect("localhost", 9999, { token: "x".repeat(MaxPayloadBytesBeforeHello) }),
      /payload too large/
    )
    assert.equal(sockets[0].hellos.length, 0)
    assert.equal(sockets[0].destroyed, true)
  })

  test("each connection says Hello again", async () => {
    const { client, sockets } = connectFake()
    await client.connect()
    await client.connect()
    assert.equal(sockets[0].hellos.length, 1)
    assert.equal(sockets[1].hellos.length, 1)
    assert.equal(client.isConnected, true)
  })

  test("a second connect() while the first is saying Hello rejects the first and says Hello again", async () => {
    let answered = 0
    const { client, sockets } = connectFake(true, (hello) => (answered++ === 0 ? null : acceptHello(hello)))
    const first = client.connect()
    await until(saidHello(sockets))

    const second = client.connect()
    await assert.rejects(first, /Reconnected/)
    assert.deepEqual(await second, serverInfo())
    assert.equal(sockets[0].destroyed, true)
    assert.equal(sockets[1].hellos.length, 1)
    assert.equal(client.isConnected, true)

    // The new connection works, and the old socket's late close doesn't touch it
    await tick()
    const pending = client.getCameraPosition()
    sockets[1].emit("data", cameraPositionResponse(1, 2, 3))
    assert.deepEqual(await pending, { x: 1, y: 2, z: 3 })
  })

  test("disconnect while saying Hello closes without sending Shutdown", async () => {
    const { client, sockets } = connectFake(true, () => null)
    const connecting = client.connect()
    await until(saidHello(sockets))
    client.disconnect()
    await assert.rejects(connecting, /Disconnected/)
    assert.equal(sockets[0].written.length, 0)
    assert.equal(sockets[0].destroyed, true)
  })
})

describe("EngineClient scene and project commands (protocol 1.3)", () => {
  const scene = {
    path: "res://assets/scenes/main.scene",
    name: "main",
    uuid: "11111111-2222-3333-4444-555555555555",
    revision: 7,
    savedRevision: 5,
  }
  const project = {
    rootPath: "C:\\Games\\A",
    userDataPath: "C:\\Users\\me\\AppData\\N2\\A",
    project: {
      formatVersion: 1,
      name: "A",
      projectId: "aaaa",
      engineVersion: "1.0.0",
      startupScene: "res://assets/scenes/main.scene",
      scenes: ["res://assets/scenes/main.scene"],
      settings: { physics: { gravity: -9.8 } },
    },
  }
  const sceneInfo = (): Buffer => frame(ResponseType.SceneInfo, Buffer.from(encodeSceneInfoResponse(scene)))
  const projectInfo = (): Buffer => frame(ResponseType.ProjectInfo, Buffer.from(encodeProjectInfoResponse(project)))
  const sentFrame = (socket: FakeSocket, i: number): { type: number; payload: Buffer } => ({
    type: socket.written[i][0],
    payload: socket.written[i].subarray(5),
  })

  test("the scene commands send their ids and payloads and answer SceneInfo", async () => {
    const { client, sockets } = connectFake()
    await client.connect()

    const opened = client.openScene(scene.path)
    sockets[0].emit("data", sceneInfo())
    assert.deepEqual(await opened, scene)
    assert.equal(sentFrame(sockets[0], 0).type, 0x25)
    assert.deepEqual(decodeOpenSceneRequest(sentFrame(sockets[0], 0).payload), { path: scene.path })

    const saved = client.saveSceneToFile("")
    sockets[0].emit("data", sceneInfo())
    assert.deepEqual(await saved, scene)
    assert.equal(sentFrame(sockets[0], 1).type, 0x26)
    assert.deepEqual(decodeSaveSceneToFileRequest(sentFrame(sockets[0], 1).payload), { path: "" })

    const created = client.newScene("res://assets/scenes/new.scene", "New")
    sockets[0].emit("data", sceneInfo())
    assert.deepEqual(await created, scene)
    assert.equal(sentFrame(sockets[0], 2).type, 0x27)
    assert.deepEqual(decodeNewSceneRequest(sentFrame(sockets[0], 2).payload), {
      path: "res://assets/scenes/new.scene",
      name: "New",
    })

    const current = client.getOpenScene()
    sockets[0].emit("data", sceneInfo())
    assert.deepEqual(await current, scene)
    assert.equal(sentFrame(sockets[0], 3).type, 0x29)
    assert.equal(sentFrame(sockets[0], 3).payload.length, 0)
  })

  test("the project commands send their ids and payloads and answer ProjectInfo", async () => {
    const { client, sockets } = connectFake()
    await client.connect()

    const info = client.getProjectInfo()
    sockets[0].emit("data", projectInfo())
    assert.deepEqual(await info, project)
    assert.equal(sentFrame(sockets[0], 0).type, 0x70)
    assert.equal(sentFrame(sockets[0], 0).payload.length, 0)

    const patch = { physics: { gravity: -1 }, input: null }
    const changed = client.setProjectSettings(patch)
    sockets[0].emit("data", projectInfo())
    assert.deepEqual(await changed, project)
    assert.equal(sentFrame(sockets[0], 1).type, 0x71)
    assert.deepEqual(decodeSetProjectSettingsRequest(sentFrame(sockets[0], 1).payload), { settings: patch })

    const startup = client.setStartupScene("")
    sockets[0].emit("data", projectInfo())
    await startup
    assert.equal(sentFrame(sockets[0], 2).type, 0x72)
    assert.deepEqual(decodeSetStartupSceneRequest(sentFrame(sockets[0], 2).payload), { path: "" })
  })

  test("the hierarchy commands send their ids and payloads and decode the answers", async () => {
    const { client, sockets } = connectFake()
    await client.connect()
    const answer = (type: number, payload: Uint8Array): void => {
      sockets[0].emit("data", frame(type, Buffer.from(payload)))
    }
    const node = {
      id: "u1",
      parentId: "",
      index: 0,
      name: "Cube",
      active: true,
      activeInHierarchy: true,
      layer: 0,
      tag: "",
      components: ["Transform", "MeshRenderer"],
    }

    const hierarchy = client.getHierarchy()
    answer(ResponseType.Hierarchy, encodeHierarchyResponse({ revision: 7, nodes: [node] }))
    assert.deepEqual(await hierarchy, { revision: 7, nodes: [node] })
    assert.equal(sentFrame(sockets[0], 0).type, 0x28)
    assert.equal(sentFrame(sockets[0], 0).payload.length, 0)

    const created = client.createEntityEx("Box", "parent", -1, "Cube")
    answer(ResponseType.EntityCreated, encodeEntityCreatedResponse({ entityId: "new-id" }))
    assert.equal(await created, "new-id")
    assert.equal(sentFrame(sockets[0], 1).type, 0x35)
    assert.deepEqual(decodeCreateEntityExRequest(sentFrame(sockets[0], 1).payload), {
      name: "Box",
      parentId: "parent",
      siblingIndex: -1,
      preset: "Cube",
    })

    const moved = client.setEntityParent("a", "", 3, true)
    answer(ResponseType.Ok, encodeOkResponse({}))
    await moved
    assert.equal(sentFrame(sockets[0], 2).type, 0x36)
    assert.deepEqual(decodeSetEntityParentRequest(sentFrame(sockets[0], 2).payload), {
      entityId: "a",
      parentId: "",
      siblingIndex: 3,
      keepWorldTransform: true,
    })

    const properties = { name: "Hero", active: false, tag: "Player", layer: 31 }
    const changed = client.setEntityProperties("a", properties)
    answer(ResponseType.Ok, encodeOkResponse({}))
    await changed
    assert.equal(sentFrame(sockets[0], 3).type, 0x37)
    assert.deepEqual(decodeSetEntityPropertiesRequest(sentFrame(sockets[0], 3).payload), { entityId: "a", properties })

    const copy = client.duplicateEntity("a")
    answer(ResponseType.EntityCreated, encodeEntityCreatedResponse({ entityId: "copy-id" }))
    assert.equal(await copy, "copy-id")
    assert.equal(sentFrame(sockets[0], 4).type, 0x38)
    assert.deepEqual(decodeDuplicateEntityRequest(sentFrame(sockets[0], 4).payload), { entityId: "a" })

    const worldMatrix = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 5, 6, 7, 1]
    const entity = {
      header: { ...node, id: "a" },
      transform: { position: { x: 1, y: 2, z: 3 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 } },
      components: [{ type: "Transform", uuid: "c1", values: { enabled: true } }],
    }
    const detail = client.getEntity("a")
    answer(ResponseType.EntityData, encodeEntityDataResponse({ entity, worldMatrix }))
    assert.deepEqual(await detail, { entity, worldMatrix })
    assert.equal(sentFrame(sockets[0], 5).type, 0x39)
    assert.deepEqual(decodeGetEntityRequest(sentFrame(sockets[0], 5).payload), { entityId: "a" })

    const placed = client.setLocalTransform("a", { x: 1, y: 2, z: 3 }, { x: 0, y: 0.5, z: 0, w: 0.5 }, { x: 2, y: 2, z: 2 })
    answer(ResponseType.Ok, encodeOkResponse({}))
    await placed
    assert.equal(sentFrame(sockets[0], 6).type, 0x3a)
    assert.deepEqual(decodeSetLocalTransformRequest(sentFrame(sockets[0], 6).payload), {
      entityId: "a",
      position: { x: 1, y: 2, z: 3 },
      rotation: { x: 0, y: 0.5, z: 0, w: 0.5 },
      scale: { x: 2, y: 2, z: 2 },
    })
  })

  test("setEntityProperties refuses an unknown key or a bad value without sending anything", async () => {
    const { client, sockets } = connectFake()
    await client.connect()
    const bad: unknown[] = [
      { colour: "red" },
      { name: 5 },
      { tag: null },
      { active: "yes" },
      { active: 1 },
      { layer: 32 },
      { layer: -1 },
      { layer: 1.5 },
      { layer: "3" },
      { name: "ok", extra: true }, // one bad key refuses the lot
      JSON.parse('{"__proto__": {}}'),
      [],
      null,
      "{}",
    ]
    for (const properties of bad) {
      await assert.rejects(client.setEntityProperties("a", properties), Error, JSON.stringify(properties))
    }
    assert.equal(sockets[0].written.length, 0)
    await assert.rejects(client.setEntityProperties("a", { colour: 1 }), /unknown property colour/)
  })

  test("the component commands send their ids and payloads and decode the answers", async () => {
    const { client, sockets } = connectFake()
    await client.connect()
    const answer = (type: number, payload: Uint8Array): void => {
      sockets[0].emit("data", frame(type, Buffer.from(payload)))
    }
    const field = { name: "volume", displayName: "Volume", kind: "Float", typeName: "float", hidden: false, readOnly: false }
    const schema = { typeName: "AudioSource", singleton: false, fields: [{ ...field, min: 0, max: 1 }], defaults: { volume: 1 } }

    const types = client.getComponentTypes()
    answer(ResponseType.ComponentTypes, encodeComponentTypesResponse({ types: [schema] }))
    assert.deepEqual(await types, [schema])
    assert.equal(sentFrame(sockets[0], 0).type, 0x60)
    assert.equal(sentFrame(sockets[0], 0).payload.length, 0)

    const added = client.addComponent("e1", "AudioSource")
    answer(ResponseType.ComponentAdded, encodeComponentAddedResponse({ componentId: "c1", values: { volume: 1 } }))
    assert.deepEqual(await added, { componentId: "c1", values: { volume: 1 } })
    assert.equal(sentFrame(sockets[0], 1).type, 0x61)
    assert.deepEqual(decodeAddComponentRequest(sentFrame(sockets[0], 1).payload), {
      entityId: "e1",
      typeName: "AudioSource",
    })

    const removed = client.removeComponent("e1", "c1")
    answer(ResponseType.Ok, encodeOkResponse({}))
    await removed
    assert.equal(sentFrame(sockets[0], 2).type, 0x62)
    assert.deepEqual(decodeRemoveComponentRequest(sentFrame(sockets[0], 2).payload), { entityId: "e1", componentId: "c1" })

    const set = client.setComponentFields("e1", "c1", { volume: 0.5 })
    answer(ResponseType.ComponentData, encodeComponentDataResponse({ values: { volume: 0.5, isActive: true } }))
    assert.deepEqual(await set, { volume: 0.5, isActive: true })
    assert.equal(sentFrame(sockets[0], 3).type, 0x63)
    assert.deepEqual(decodeSetComponentFieldsRequest(sentFrame(sockets[0], 3).payload), {
      entityId: "e1",
      componentId: "c1",
      values: { volume: 0.5 },
    })

    const got = client.getComponent("e1", "c1")
    answer(ResponseType.ComponentData, encodeComponentDataResponse({ values: { volume: 1 } }))
    assert.deepEqual(await got, { volume: 1 })
    assert.equal(sentFrame(sockets[0], 4).type, 0x64)
    assert.deepEqual(decodeGetComponentRequest(sentFrame(sockets[0], 4).payload), { entityId: "e1", componentId: "c1" })

    const luaSchema = {
      typeName: "LuaComponent",
      singleton: false,
      fields: [{ ...field, name: "speed", container: "scriptData" }],
    }
    const lua = client.getLuaFields("e1", "c1")
    answer(ResponseType.LuaFields, encodeLuaFieldsResponse({ schema: luaSchema }))
    assert.deepEqual(await lua, luaSchema)
    assert.equal(sentFrame(sockets[0], 5).type, 0x65)
    assert.deepEqual(decodeGetLuaFieldsRequest(sentFrame(sockets[0], 5).payload), { entityId: "e1", componentId: "c1" })
  })

  test("the component commands refuse bad arguments, and malformed schemas, without sending anything bad", async () => {
    const { client, sockets } = connectFake()
    await client.connect()
    await assert.rejects(client.addComponent("", "Light"), /entityId must be a non-empty string/)
    await assert.rejects(client.addComponent("e1", ""), /typeName must be a non-empty string/)
    await assert.rejects(client.removeComponent("e1", ""), /componentId/)
    await assert.rejects(client.setComponentFields("e1", "c1", [1]), /values must be a JSON object/)
    await assert.rejects(client.setComponentFields("e1", "c1", null), /values must be a JSON object/)
    await assert.rejects(client.setComponentFields("e1", "c1", "{}"), /values must be a JSON object/)
    await assert.rejects(client.getComponent("", "c1"), /entityId/)
    await assert.rejects(client.getLuaFields("e1", "a b"), /componentId/)
    assert.equal(sockets[0].written.length, 0)

    // A malformed schema from the host is an error for the caller, not a bad value for the inspector
    const bad = client.getComponentTypes()
    sockets[0].emit(
      "data",
      frame(ResponseType.ComponentTypes, Buffer.from(encodeComponentTypesResponse({ types: [{ typeName: "X" } as never] })))
    )
    await assert.rejects(bad, /singleton must be a boolean|fields must be an array/)
  })

  test("AddComponent's answer must carry the new component's UUID", async () => {
    const { client, sockets } = connectFake()
    await client.connect()
    const added = client.addComponent("e1", "Light")
    sockets[0].emit(
      "data",
      frame(ResponseType.ComponentAdded, Buffer.from(encodeComponentAddedResponse({ componentId: "", values: {} })))
    )
    await assert.rejects(added, /without the new component's UUID/)
  })

  test("the undo, group and autosave commands send their ids and payloads and decode the answers", async () => {
    const { client, sockets } = connectFake()
    await client.connect()
    const answer = (type: number, payload: Uint8Array): void => {
      sockets[0].emit("data", frame(type, Buffer.from(payload)))
    }
    const result = { label: "Create Cube", revision: 7, canUndo: true, canRedo: true, savedRevision: 3 }

    const undone = client.undo()
    answer(ResponseType.EditResult, encodeEditResultResponse(result))
    assert.deepEqual(await undone, result)
    assert.equal(sentFrame(sockets[0], 0).type, 0x90)
    assert.equal(sentFrame(sockets[0], 0).payload.length, 0)

    const redone = client.redo()
    answer(ResponseType.EditResult, encodeEditResultResponse({ ...result, canRedo: false }))
    assert.deepEqual(await redone, { ...result, canRedo: false })
    assert.equal(sentFrame(sockets[0], 1).type, 0x91)

    const began = client.beginEditGroup("Move 3 objects")
    answer(ResponseType.Ok, encodeOkResponse({}))
    await began
    assert.equal(sentFrame(sockets[0], 2).type, 0x92)
    assert.deepEqual(decodeBeginEditGroupRequest(sentFrame(sockets[0], 2).payload), { label: "Move 3 objects" })

    const ended = client.endEditGroup()
    answer(ResponseType.Ok, encodeOkResponse({}))
    await ended
    assert.equal(sentFrame(sockets[0], 3).type, 0x93)
    assert.equal(sentFrame(sockets[0], 3).payload.length, 0)

    const entries = [
      { label: "Create Cube", bytes: 300 },
      { label: "Delete Cube", bytes: 90000 },
    ]
    const history = client.getHistory()
    answer(ResponseType.History, encodeHistoryResponse({ cursor: 1, entries }))
    assert.deepEqual(await history, { cursor: 1, entries })
    assert.equal(sentFrame(sockets[0], 4).type, 0x94)

    const none = client.getAutosave()
    answer(ResponseType.Autosave, encodeAutosaveResponse({ info: { exists: false } }))
    assert.deepEqual(await none, { exists: false })
    assert.equal(sentFrame(sockets[0], 5).type, 0x95)

    const found = { exists: true, path: "C:/p/.n2/autosave/scenes/Main.scene", size: 1234, modified: 1_790_000_000_000 }
    const autosave = client.getAutosave()
    answer(ResponseType.Autosave, encodeAutosaveResponse({ info: found }))
    assert.deepEqual(await autosave, found)

    const scene = { path: "res://scenes/Main.scene", name: "Main", uuid: "u", revision: 8, savedRevision: 3 }
    const restored = client.restoreAutosave()
    answer(ResponseType.SceneInfo, encodeSceneInfoResponse(scene as never))
    assert.deepEqual(await restored, scene)
    assert.equal(sentFrame(sockets[0], 7).type, 0x96)

    const discarded = client.discardAutosave()
    answer(ResponseType.Ok, encodeOkResponse({}))
    await discarded
    assert.equal(sentFrame(sockets[0], 8).type, 0x97)

    const flushed = client.flushAutosave()
    answer(ResponseType.Autosave, encodeAutosaveResponse({ info: found }))
    assert.deepEqual(await flushed, found)
    assert.equal(sentFrame(sockets[0], 9).type, 0x98)
  })

  test("the history commands refuse a bad label, and a malformed answer, without trusting it", async () => {
    const { client, sockets } = connectFake()
    await client.connect()
    await assert.rejects(client.beginEditGroup("a\0b"), /label/)
    await assert.rejects(client.beginEditGroup(5 as never), /label/)
    assert.equal(sockets[0].written.length, 0)

    const answer = (type: number, payload: Uint8Array): void => {
      sockets[0].emit("data", frame(type, Buffer.from(payload)))
    }
    const history = client.getHistory()
    answer(ResponseType.History, encodeHistoryResponse({ cursor: 3, entries: [{ label: "a", bytes: 1 }] }))
    await assert.rejects(history, /cursor 3 is past its 1 entries/)

    const autosave = client.getAutosave()
    answer(ResponseType.Autosave, encodeAutosaveResponse({ info: { exists: true, size: "big" } as never }))
    await assert.rejects(autosave, /size must be a non-negative number/)
  })

  test("an Error answer rejects with the host's message", async () => {
    const { client, sockets } = connectFake()
    await client.connect()
    const pending = client.openScene("res://nope.txt")
    sockets[0].emit("data", frame(ResponseType.Error, Buffer.from("not a scene path")))
    await assert.rejects(pending, /not a scene path/)
  })

  test("a plain Error answer (all a 1.10 host sends) is an EngineError with no code", async () => {
    const { client, sockets } = connectFake()
    await client.connect()
    const pending = client.openScene("res://nope.txt")
    sockets[0].emit("data", frame(ResponseType.Error, Buffer.from("read-only host: OpenScene is not allowed")))
    await assert.rejects(pending, (e: unknown) => {
      assert.ok(e instanceof EngineError)
      assert.equal(e.code, undefined)
      assert.equal(isDenialCode(e.code), false)
      assert.equal(e.message, "read-only host: OpenScene is not allowed")
      return true
    })
  })

  test("an ErrorCoded answer rejects with an EngineError carrying the host's message and its code", async () => {
    const { client, sockets } = connectFake()
    await client.connect()
    const pending = client.destroyEntity("a")
    const message = "read-only host: DestroyEntity is not allowed"
    sockets[0].emit("data", frame(ResponseType.ErrorCoded, Buffer.from(encodeErrorCodedResponse({ message, code: "readOnly" }))))
    await assert.rejects(pending, (e: unknown) => {
      assert.ok(e instanceof EngineError)
      assert.equal(e.code, "readOnly")
      assert.equal(e.message, message)
      assert.equal(e.command, "DestroyEntity")
      assert.equal(isDenialCode(e.code), true)
      return true
    })
    // The connection stays open and the next answer matches the next request
    assert.equal(client.isConnected, true)
    const next = client.getCameraPosition()
    sockets[0].emit("data", cameraPositionResponse(1, 2, 3))
    assert.deepEqual(await next, { x: 1, y: 2, z: 3 })
  })

  test("an unknown ErrorCoded code is an error, not a denial", async () => {
    const { client, sockets } = connectFake()
    await client.connect()
    const pending = client.getCameraPosition()
    sockets[0].emit("data", frame(ResponseType.ErrorCoded, Buffer.from(encodeErrorCodedResponse({ message: "later", code: "someNewCode" }))))
    await assert.rejects(pending, (e: unknown) => e instanceof EngineError && e.code === "someNewCode" && !isDenialCode(e.code))
  })

  test("an ErrorCoded answer with no message still says which command failed", async () => {
    const { client, sockets } = connectFake()
    await client.connect()
    const pending = client.getCameraPosition()
    sockets[0].emit("data", frame(ResponseType.ErrorCoded, Buffer.from(encodeErrorCodedResponse({ message: "", code: "forbidden" }))))
    await assert.rejects(pending, (e: unknown) => e instanceof EngineError && /GetCameraPosition failed/.test(e.message) && e.code === "forbidden")
  })
})

describe("EngineClient against a read-only host (protocol 1.11)", () => {
  test("ServerInfo.readOnly is kept for the connection", async () => {
    const { client } = connectFake(true, () =>
      Buffer.from(encodeFrame(ResponseType.ServerInfo, encodeServerInfoResponse({ ...serverInfo(), readOnly: true })))
    )
    const info = await client.connect()
    assert.equal(info.readOnly, true)
    assert.equal(client.serverInfo?.readOnly, true)
  })

  test("a 1.10 host's ServerInfo, which ends before readOnly, connects as a host that is not read-only", async () => {
    const full = encodeServerInfoResponse({ ...serverInfo("1.10.0"), readOnly: false })
    // readOnly's byte, then user's and role's empty strings (4 bytes each)
    const short = full.subarray(0, full.length - 9)
    const { client } = connectFake(true, () => Buffer.from(encodeFrame(ResponseType.ServerInfo, short)))
    const info = await client.connect()
    assert.equal(info.readOnly, false)
    assert.equal(info.protocolVersion, "1.10.0")
  })

  test("a 1.11 host's ServerInfo, which ends before user and role, connects with no user and no role", async () => {
    const full = encodeServerInfoResponse({ ...serverInfo("1.11.0"), readOnly: true })
    const short = full.subarray(0, full.length - 8)
    const { client } = connectFake(true, () => Buffer.from(encodeFrame(ResponseType.ServerInfo, short)))
    const info = await client.connect()
    assert.equal(info.readOnly, true)
    assert.equal(info.user, "")
    assert.equal(info.role, "")
  })

  test("a 1.12 host's ServerInfo carries the user and role", async () => {
    const { client } = connectFake(true, () =>
      Buffer.from(
        encodeFrame(ResponseType.ServerInfo, encodeServerInfoResponse({ ...serverInfo(), user: "alice", role: "editor" }))
      )
    )
    const info = await client.connect()
    assert.equal(info.user, "alice")
    assert.equal(info.role, "editor")
    assert.equal(client.serverInfo?.role, "editor")
  })
})

describe("EngineClient viewport commands (protocol 1.7)", () => {
  const sentFrame = (socket: FakeSocket, i: number): { type: number; payload: Buffer } => ({
    type: socket.written[i][0],
    payload: socket.written[i].subarray(5),
  })

  test("renderFrameIfChanged sends the revision held and decodes both answers", async () => {
    const { client, sockets } = connectFake()
    await client.connect()
    const answer = (type: number, payload: Uint8Array): void => {
      sockets[0].emit("data", frame(type, Buffer.from(payload)))
    }

    const changed = client.renderFrameIfChanged(0)
    const pixels = new Uint8Array([1, 2, 3, 255, 4, 5, 6, 255])
    answer(ResponseType.FrameUpdate, encodeFrameUpdateResponse({ revision: 7, modified: true, width: 2, height: 1, pixels }))
    const first = await changed
    assert.equal(sentFrame(sockets[0], 0).type, CommandType.RenderFrameIfChanged)
    assert.deepEqual(decodeRenderFrameIfChangedRequest(sentFrame(sockets[0], 0).payload), { sinceRevision: 0 })
    assert.equal(first.modified, true)
    assert.equal(first.revision, 7)
    assert.deepEqual([first.width, first.height], [2, 1])
    assert.deepEqual([...first.pixels], [...pixels])

    const idle = client.renderFrameIfChanged(7)
    answer(
      ResponseType.FrameUpdate,
      encodeFrameUpdateResponse({ revision: 7, modified: false, width: 2, height: 1, pixels: new Uint8Array(0) })
    )
    const second = await idle
    assert.deepEqual(decodeRenderFrameIfChangedRequest(sentFrame(sockets[0], 1).payload), { sinceRevision: 7 })
    assert.equal(second.modified, false)
    assert.equal(second.pixels.length, 0)
  })

  test("setEditorCamera and getEditorCamera send and decode the pose and the matrices", async () => {
    const { client, sockets } = connectFake()
    await client.connect()
    const answer = (type: number, payload: Uint8Array): void => {
      sockets[0].emit("data", frame(type, Buffer.from(payload)))
    }

    const set = client.setEditorCamera({ x: 1, y: 2, z: 3 }, { x: 0, y: 0, z: 0, w: 1 }, 60, false, 5, 0.5, 500)
    answer(ResponseType.Ok, encodeOkResponse({}))
    await set
    assert.equal(sentFrame(sockets[0], 0).type, CommandType.SetEditorCamera)
    assert.deepEqual(decodeSetEditorCameraRequest(sentFrame(sockets[0], 0).payload), {
      position: { x: 1, y: 2, z: 3 },
      rotation: { x: 0, y: 0, z: 0, w: 1 },
      fovY: 60,
      orthographic: false,
      orthoSize: 5,
      nearPlane: 0.5,
      farPlane: 500,
    })

    const view = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -1, -2, -3, 1]
    const projection = [2, 0, 0, 0, 0, 2, 0, 0, 0, 0, -1, -1, 0, 0, -1, 0]
    const get = client.getEditorCamera()
    answer(
      ResponseType.EditorCamera,
      encodeEditorCameraResponse({
        position: { x: 1, y: 2, z: 3 },
        rotation: { x: 0, y: 0, z: 0, w: 1 },
        fovY: 60,
        orthographic: false,
        orthoSize: 5,
        nearPlane: 0.5,
        farPlane: 500,
        view,
        projection,
      })
    )
    const camera = await get
    assert.equal(sentFrame(sockets[0], 1).type, CommandType.GetEditorCamera)
    assert.deepEqual(camera.view, view)
    assert.deepEqual(camera.projection, projection)
    assert.equal(camera.nearPlane, 0.5)
  })

  test("pickEntity and getEntityBounds send their arguments and decode the answers (protocol 1.8.0)", async () => {
    const { client, sockets } = connectFake()
    await client.connect()
    const answer = (type: number, payload: Uint8Array): void => {
      sockets[0].emit("data", frame(type, Buffer.from(payload)))
    }

    const pick = client.pickEntity(12.5, 300.25, false)
    answer(ResponseType.PickResult, encodePickResultResponse({ entityId: "abc", point: { x: 1, y: 2, z: 3 }, distance: 4.5, normal: { x: 0, y: 0, z: 1 } }))
    const hit = await pick
    assert.equal(sentFrame(sockets[0], 0).type, CommandType.PickEntity)
    assert.deepEqual(decodePickEntityRequest(sentFrame(sockets[0], 0).payload), { x: 12.5, y: 300.25, includeInactive: false })
    assert.equal(hit.entityId, "abc")
    assert.equal(hit.distance, 4.5)
    assert.deepEqual(hit.point, { x: 1, y: 2, z: 3 })
    assert.deepEqual(hit.normal, { x: 0, y: 0, z: 1 }) // protocol 1.27.0

    const miss = client.pickEntity(1, 2, true)
    answer(ResponseType.PickResult, encodePickResultResponse({ entityId: "", point: { x: 0, y: 0, z: 0 }, distance: 0, normal: { x: 0, y: 0, z: 0 } }))
    assert.equal((await miss).entityId, "")
    assert.equal(decodePickEntityRequest(sentFrame(sockets[0], 1).payload).includeInactive, true)

    const bounds = client.getEntityBounds(["a", "b"])
    answer(
      ResponseType.Bounds,
      encodeBoundsResponse({ bounds: [{ id: "a", min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 2, z: 3 } }] })
    )
    const response = await bounds
    assert.equal(sentFrame(sockets[0], 2).type, CommandType.GetEntityBounds)
    assert.deepEqual(decodeGetEntityBoundsRequest(sentFrame(sockets[0], 2).payload), { entityIds: ["a", "b"] })
    assert.deepEqual(response.bounds, [{ id: "a", min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 2, z: 3 } }])
  })

  test("pickEntities sends its arguments and checks the list it gets (protocol 1.47.0)", async () => {
    const { client, sockets } = connectFake()
    await client.connect()
    const answer = (hits: unknown): void => {
      sockets[0].emit("data", frame(ResponseType.PickResults, Buffer.from(encodePickResultsResponse({ hits: hits as never }))))
    }
    const hit = (entityId: string, distance: number) => ({ entityId, point: { x: 0, y: 0, z: -distance }, distance, normal: { x: 0, y: 0, z: 1 } })

    const all = client.pickEntities(12.5, 300.25, true, 64)
    answer([hit("near", 1), hit("far", 2)])
    assert.deepEqual(await all, [hit("near", 1), hit("far", 2)])
    assert.equal(sentFrame(sockets[0], 0).type, CommandType.PickEntities)
    assert.deepEqual(decodePickEntitiesRequest(sentFrame(sockets[0], 0).payload), { x: 12.5, y: 300.25, includeInactive: true, maxHits: 64 })

    const miss = client.pickEntities(1, 2, false, 1)
    answer([])
    assert.deepEqual(await miss, [])

    // More than asked for, or an entry without an id, is refused
    const tooMany = client.pickEntities(1, 2, false, 1)
    answer([hit("a", 1), hit("b", 2)])
    await assert.rejects(tooMany, /more than the 1 asked for/)
    const noId = client.pickEntities(1, 2, false, 4)
    answer([{ ...hit("a", 1), entityId: "" }])
    await assert.rejects(noId, /no entityId/)
    const notAList = client.pickEntities(1, 2, false, 4)
    answer({ entityId: "a" })
    await assert.rejects(notAList, /not an array/)

    // maxHits outside 1..64 is refused before anything is sent
    const sent = sockets[0].written.length
    for (const bad of [0, 65, 1.5, NaN]) await assert.rejects(client.pickEntities(1, 2, false, bad), /maxHits/)
    assert.equal(sockets[0].written.length, sent)
  })

  test("pickEntities is refused for a host before protocol 1.47.0, without asking it", async () => {
    const { client, sockets } = connectFake(true, () =>
      Buffer.from(encodeFrame(ResponseType.ServerInfo, encodeServerInfoResponse(serverInfo("1.46.0"))))
    )
    await client.connect()
    const sent = sockets[0].written.length
    await assert.rejects(client.pickEntities(1, 2, false, 64), /needs protocol 1\.47\.0/)
    assert.equal(sockets[0].written.length, sent)
  })
})
