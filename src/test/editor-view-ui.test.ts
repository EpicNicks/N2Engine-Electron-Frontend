// The game's screen-space UI in the editor view (protocol 1.46.0): the version gate, the request an older host gets, the
// viewport controller's choices and what the project saves.
import { test, describe, before, after } from "node:test"
import * as assert from "node:assert/strict"
import * as net from "node:net"
import { EngineClient } from "../protocol/engine-client"
import { FrameReader } from "../protocol/framing"
import { CommandType, ResponseType, encodeFrame, encodeOkResponse, encodeServerInfoResponse } from "../protocol/protocol.generated"
import { DefaultUIScreenSize, hostHasEditorViewUI, isUIScreenSize } from "../protocol/editor-view-ui"
import { ViewPreferencesPref } from "../renderer/viewport-view-prefs"
import { rig, settle } from "./viewport-rig"

test("only a 1.46.0 or later host takes the UI options", () => {
  assert.equal(hostHasEditorViewUI("1.45.0"), false)
  assert.equal(hostHasEditorViewUI("1.46.0"), true)
  assert.equal(hostHasEditorViewUI("1.100.2"), true)
  assert.equal(hostHasEditorViewUI("2.0.0"), true)
  assert.equal(hostHasEditorViewUI("1.46"), false)
  assert.equal(hostHasEditorViewUI(undefined), false)
})

test("a UI size is both 0 or both 1 to 16384", () => {
  assert.equal(isUIScreenSize(0, 0), true)
  assert.equal(isUIScreenSize(1920, 1080), true)
  assert.equal(isUIScreenSize(16384, 1), true)
  assert.equal(isUIScreenSize(0, 1080), false)
  assert.equal(isUIScreenSize(16385, 1080), false)
  assert.equal(isUIScreenSize(19.5, 1080), false)
  assert.equal(isUIScreenSize(-1, 1080), false)
  assert.equal(isUIScreenSize("1920", 1080), false)
})

describe("a 1.45.0 host", () => {
  const requests: Array<{ type: number; payload: Buffer }> = []
  let server: net.Server
  let port = 0
  const clients: EngineClient[] = []

  before(async () => {
    server = net.createServer((socket) => {
      const reader = new FrameReader()
      socket.on("data", (chunk: Buffer) => {
        for (const frame of reader.push(chunk)) {
          if (frame.type === CommandType.Hello) {
            socket.write(encodeFrame(ResponseType.ServerInfo, encodeServerInfoResponse({
              protocolVersion: "1.45.0", engineVersion: "1.0.0", capabilities: ["editorTooling"], projectLoaded: true, readOnly: false, user: "", role: "",
            })))
          } else {
            requests.push({ type: frame.type, payload: Buffer.from(frame.payload) })
            socket.write(encodeFrame(ResponseType.Ok, encodeOkResponse({})))
          }
        }
      })
      socket.on("error", () => {})
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    port = (server.address() as net.AddressInfo).port
  })

  after(async () => {
    for (const client of clients) client.close()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  test("gets the wireframe flag alone, and asking it for the UI is refused before anything is sent", async () => {
    const client = new EngineClient()
    clients.push(client)
    await client.connect("127.0.0.1", port, {})
    requests.length = 0
    await client.setEditorViewOptions(true, false, 1920, 1080)
    assert.equal(requests.length, 1)
    assert.equal(requests[0].type, CommandType.SetEditorViewOptions)
    assert.deepEqual([...requests[0].payload], [1])
    await assert.rejects(client.setEditorViewOptions(false, true, 1920, 1080), /needs protocol 1\.46\.0/)
    assert.equal(requests.length, 1)
  })
})

test("showing the game's UI tells the host with the chosen size, and a new size is sent", async () => {
  const r = rig({ viewOptions: { ui: true } })
  await r.ready()
  assert.equal(r.controller.canViewUI, true)
  r.controller.setUI(true)
  await settle()
  assert.deepEqual(r.viewOptionsSent.at(-1), { wireframe: false, ui: true, uiWidth: 1920, uiHeight: 1080 })
  r.controller.setUISize({ width: 0, height: 0 })
  await settle()
  assert.deepEqual(r.viewOptionsSent.at(-1), { wireframe: false, ui: true, uiWidth: 0, uiHeight: 0 })
  const sent = r.viewOptionsSent.length
  r.controller.setUISize({ width: 0, height: 0 })
  await settle()
  assert.equal(r.viewOptionsSent.length, sent, "the same size again sends nothing")
  r.controller.setUI(false)
  await settle()
  assert.deepEqual(r.viewOptionsSent.at(-1), { wireframe: false, ui: false, uiWidth: 0, uiHeight: 0 })
})

test("the size alone sends nothing while the UI is hidden", async () => {
  const r = rig({ viewOptions: { ui: true } })
  await r.ready()
  r.controller.setUISize({ width: 1280, height: 720 })
  await settle()
  assert.deepEqual(r.viewOptionsSent, [])
})

test("a host without the UI option is never asked for it, and the choice is kept", async () => {
  const r = rig({ viewOptions: {} })
  await r.ready()
  assert.equal(r.controller.canViewUI, false)
  r.controller.setUI(true)
  await settle()
  assert.deepEqual(r.viewOptionsSent, [])
  assert.equal(r.controller.viewPreferences.value.ui, true)
  r.controller.setWireframe(true)
  await settle()
  assert.deepEqual(r.viewOptionsSent, [{ wireframe: true, ui: false, uiWidth: 0, uiHeight: 0 }])
  assert.deepEqual(r.errors, [])
})

test("a new connection sends the UI choice again", async () => {
  const r = rig({ viewOptions: { ui: true } })
  await r.ready()
  r.controller.setUI(true)
  await settle()
  r.controller.disconnected()
  await r.controller.connected()
  await settle()
  assert.equal(r.viewOptionsSent.length, 2)
  assert.deepEqual(r.viewOptionsSent[1], r.viewOptionsSent[0])
})

test("Frame UI looks at the screen rectangle from the front in 2D mode", async () => {
  const r = rig({ viewOptions: { ui: true } })
  await r.ready()
  r.controller.setUI(true)
  assert.equal(r.controller.frameUI(), true)
  const camera = r.controller.camera
  assert.equal(camera.mode2D, true)
  assert.equal(camera.orthographic, true)
  assert.deepEqual(camera.target, { x: 960, y: 540, z: 0 })
  // An 800 x 600 view: 1920 wide needs 1440 high, more than 1080
  assert.ok(Math.abs(camera.orthoSize - (1440 / 2) * 1.3) < 1e-6, String(camera.orthoSize))
  assert.ok(camera.toRequest().position.z > 0, "in front of the UI, looking at it")
})

test("the saved view options keep the UI choice and drop a size no host takes", () => {
  const read = (raw: unknown) => ViewPreferencesPref.validate(raw)
  assert.equal(read({})?.ui, false)
  assert.deepEqual(read({})?.uiSize, DefaultUIScreenSize)
  assert.equal(read({ ui: "true" })?.ui, false)
  assert.equal(read({ ui: true })?.ui, true)
  assert.deepEqual(read({ uiSize: { width: 1280, height: 720 } })?.uiSize, { width: 1280, height: 720 })
  assert.deepEqual(read({ uiSize: { width: 0, height: 0 } })?.uiSize, { width: 0, height: 0 })
  assert.deepEqual(read({ uiSize: { width: 1280, height: 0 } })?.uiSize, DefaultUIScreenSize)
  assert.deepEqual(read({ uiSize: { width: 99999, height: 720 } })?.uiSize, DefaultUIScreenSize)
})
