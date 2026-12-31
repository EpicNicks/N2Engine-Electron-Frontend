// The profiler's client side (protocol 1.54.0): the commands, a capture read in parts and put together again, the shape check
// of the host's answer, and the engine's analysis (a copy) with the types this repository gives it.
import { test, describe } from "node:test"
import * as assert from "node:assert/strict"
import { EngineClient } from "../protocol/engine-client"
import { CaptureError, ProfileChunkBytes, compareCaptures, counterSeries, frameIndex, frameScopes, frameTree, readCapture, reportOf, validateProfileInfo } from "../protocol/profile"
import { exampleGame } from "../protocol/profile-example.generated"
import type { ProfileInfo } from "../protocol/protocol.generated"

const slow = "res://scripts/Slow.lua"
const example = (slowMs = 4): Uint8Array => (exampleGame as unknown as (options: { slowMs: number }) => Uint8Array)({ slowMs })
const info = (more: Partial<ProfileInfo> = {}): ProfileInfo => ({ available: true, ok: true, id: 3, state: "ready", frames: 60, ...more })

/** A client whose host is `answer` */
function clientOf(answer: (request: { id: number; offset: number; maxBytes: number }) => { info: unknown; data: Uint8Array }): { client: EngineClient; asked: number[][] } {
  const client = new EngineClient()
  const asked: number[][] = []
  const stub = client as unknown as { send(command: unknown, request: { id: number; offset: number; maxBytes: number }): Promise<unknown> }
  stub.send = async (_command, request) => {
    asked.push([request.id, request.offset, request.maxBytes])
    return answer(request)
  }
  return { client, asked }
}

describe("reading a capture from the host", () => {
  test("the parts are put together, whatever size the host gives", async () => {
    const bytes = example()
    const { client, asked } = clientOf((r) =>
      r.maxBytes === 0 ? { info: info({ size: bytes.length }), data: new Uint8Array() } : { info: info({ offset: r.offset }), data: bytes.slice(r.offset, r.offset + 10000) }
    )
    assert.deepEqual(await client.downloadProfile(), bytes)
    assert.deepEqual(asked[0], [0, 0, 0])
    assert.deepEqual(asked[1], [3, 0, ProfileChunkBytes])
    assert.deepEqual(asked[2], [3, 10000, ProfileChunkBytes])
  })

  test("an unfinished recording, another part than was asked for, and an endless answer are errors", async () => {
    await assert.rejects(clientOf(() => ({ info: info({ state: "recording" }), data: new Uint8Array() })).client.downloadProfile(), /no finished profile/)
    const answers = (data: Uint8Array, offset: number) => clientOf((r) => (r.maxBytes === 0 ? { info: info({ size: 100 }), data: new Uint8Array() } : { info: info({ offset }), data })).client
    await assert.rejects(answers(new Uint8Array(10), 50).downloadProfile(), /not the part/)
    await assert.rejects(answers(new Uint8Array(0), 0).downloadProfile(), /not the part/)
    await assert.rejects(answers(new Uint8Array(101), 0).downloadProfile(), /not the part/)
    const gone = clientOf((r) => (r.maxBytes === 0 ? { info: info({ size: 100 }), data: new Uint8Array() } : { info: info({ ok: false, error: "That recording is gone" }), data: new Uint8Array() }))
    await assert.rejects(gone.client.downloadProfile(), /That recording is gone/)
  })

  test("an answer of another shape is refused", () => {
    assert.throws(() => validateProfileInfo(null), /unexpected shape/)
    assert.throws(() => validateProfileInfo({ ...info(), size: -1 }), /unexpected shape/)
    assert.throws(() => validateProfileInfo({ ...info(), frames: "60" }), /unexpected shape/)
    assert.equal(validateProfileInfo({ ...info(), newer: 1 }).id, 3)
  })
})

describe("the engine's analysis", () => {
  test("names the slow script by file and callback, and a frame's scopes and counters are there for the panel", () => {
    const capture = readCapture(example())
    const top = reportOf(capture).scopes[0]
    assert.deepEqual([top.source, top.scope, top.category], [slow, "OnUpdate", "script"])
    const index = frameIndex(capture, reportOf(capture).worstFrames[0].frame)
    assert.ok(index >= 0)
    const lanes = frameScopes(capture, index)
    assert.equal(lanes[0].kind, "main")
    assert.ok(lanes[0].scopes.some((scope) => scope.source === slow))
    assert.ok(frameTree(capture, index).tree.children.length > 0)
    const counter = counterSeries(capture)[0]
    assert.ok(counter.series.length > 0 && counter.series[0].length === 2)
  })

  test("a comparison says what got faster", () => {
    const result = compareCaptures(readCapture(example(4)), readCapture(example(1)))
    assert.ok(result.frame.significant && result.frame.changeMs < 0)
    assert.equal(result.scopes[0].source, slow)
  })

  test("what is no capture is refused with a message for the user", () => {
    assert.throws(() => readCapture(new Uint8Array(40)), (e: unknown) => e instanceof CaptureError && /not an N2Engine profiler capture/.test((e as Error).message))
  })
})
