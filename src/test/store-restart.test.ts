// A restart of the editor's host keeps the open scene: its unsaved changes go to the autosave (FlushAutosave, protocol
// 1.52.0), and the new host opens the scene and restores them. What can't be kept is asked about, as before.
import { test, describe } from "node:test"
import * as assert from "node:assert/strict"
import type { SceneInfoResponse } from "../protocol/protocol.generated"
import { EditorStore } from "../renderer/store"
import { FakeApi, FakeTimers, settle } from "./fake-store-api"

const main = "res://scenes/Main.scene"
const level = "res://scenes/Level.scene"
const info = (path: string, name: string, revision = 1, savedRevision = 1): SceneInfoResponse => ({ path, name, uuid: "u-" + path, revision, savedRevision })

/** A project whose host has the scene open */
async function open(scene: SceneInfoResponse, version = "1.52.0") {
  const api = new FakeApi()
  api.info = { ...api.info, protocolVersion: version }
  api.openScene = scene
  const store = new EditorStore(api, { timers: new FakeTimers(), now: () => 0 })
  await store.openRecent("C:\\Games\\A")
  await settle()
  api.calls.length = 0
  api.autosaveCalls.length = 0
  return { api, store }
}
const acts = (api: FakeApi) => api.calls.filter((c) => c === "restart" || /^(openScene|newScene) /.test(c))

describe("restarting the host with the scene", () => {
  test("unsaved changes are flushed, the scene is opened again and they are restored, and nothing is asked", async () => {
    const { api, store } = await open(info(level, "Level", 5, 2))
    api.restartWith(info(main, "Main"))
    api.restored = info(level, "Level", 2, 1)
    // The host found the autosave when it opened the scene
    api.autosave = { exists: true }
    assert.equal(await store.restartHost(), true)
    await settle()
    assert.deepEqual(acts(api), ["restart", `openScene ${level}`])
    assert.deepEqual(
      api.autosaveCalls.filter((c) => c !== "getAutosave"),
      ["flushAutosave", "restoreAutosave"]
    )
    assert.deepEqual(api.asked, [])
    assert.equal(store.scene.value?.path, level)
    assert.equal(store.sceneDirty.value, true, "still unsaved")
    assert.equal(store.busy.value, null)
  })

  test("the scene the new host has open already is not opened again", async () => {
    const { api, store } = await open(info(main, "Main", 5, 2))
    api.restartWith(info(main, "Main"))
    api.restored = info(main, "Main", 2, 1)
    await store.restartHost()
    assert.deepEqual(acts(api), ["restart"])
    assert.ok(api.autosaveCalls.includes("restoreAutosave"))
  })

  test("a scene without unsaved changes is only opened again; one the crash of another session left is asked about then", async () => {
    const { api, store } = await open(info(level, "Level"))
    api.restartWith(info(main, "Main"))
    api.autosave = { exists: true, size: 10 }
    await store.restartHost()
    await settle()
    assert.deepEqual(acts(api), ["restart", `openScene ${level}`])
    assert.ok(!api.autosaveCalls.includes("flushAutosave") && !api.autosaveCalls.includes("restoreAutosave"))
    assert.equal(api.asked.length, 1)
    assert.match(api.asked[0], /^autosave: Level has an autosave/)
  })

  test("a scene without a file is made again under its name before its changes are restored", async () => {
    const { api, store } = await open(info("", "Sketch", 4, 0))
    api.restartWith(info(main, "Main"))
    api.restored = info("", "Sketch", 2, 1)
    await store.restartHost()
    assert.deepEqual(acts(api), ["restart", "newScene  name=Sketch"])
    assert.equal(store.scene.value?.name, "Sketch")
  })

  test("the last edits are sent before the changes are written, and the view comes back after the scene", async () => {
    const { api, store } = await open(info(main, "Main", 5, 2))
    api.restartWith(info(main, "Main"))
    api.restored = info(main, "Main", 2, 1)
    const order: string[] = []
    store.settleEdits = async () => void order.push(`settle ${api.autosaveCalls.includes("flushAutosave")}`)
    store.keptOverRestart.push(() => {
      order.push(`keep ${api.calls.includes("restart")}`)
      return () => void order.push(`put back ${api.autosaveCalls.includes("restoreAutosave")}`)
    })
    await store.restartHost()
    assert.deepEqual(order, ["settle false", "keep false", "put back true"])
  })

  test("a host without FlushAutosave, or one that can't write it, asks first; a cancel keeps the host", async () => {
    const old = await open(info(level, "Level", 5, 2), "1.51.0")
    old.api.restartWith(info(main, "Main"))
    old.api.unsavedAnswers.push("cancel")
    assert.equal(await old.store.restartHost(), false)
    assert.deepEqual(old.api.autosaveCalls, [])
    assert.match(old.api.asked[0], /Discard and restart the host/)
    assert.deepEqual(acts(old.api), [])

    const { api, store } = await open(info(level, "Level", 5, 2))
    api.restartWith(info(main, "Main"))
    api.flushError = "The scene has an autosave from an earlier session"
    api.unsavedAnswers.push("discard")
    assert.equal(await store.restartHost(), true)
    assert.match(api.asked[0], /Discard and restart the host/)
    assert.deepEqual(acts(api), ["restart", `openScene ${level}`], "the scene comes back from its file")
    assert.ok(!api.autosaveCalls.includes("restoreAutosave"))
  })

  test("changes that can't be restored say where they are, and Recover autosave stays on offer", async () => {
    const { api, store } = await open(info(main, "Main", 5, 2))
    api.restartWith(info(main, "Main"))
    api.restored = null
    await store.restartHost()
    assert.match(store.error.value ?? "", /couldn't be put back: There is no autosave[^]*Edit > Recover autosave/)
    assert.equal(store.autosaveOutstanding.value, true)
  })

  test("a new host that doesn't start: the restart after it brings the scene back", async () => {
    const { api, store } = await open(info(level, "Level", 5, 2))
    api.restartWith(null, "N2EditorHost exited with code 3")
    assert.equal(await store.restartHost(), false)
    assert.match(store.error.value ?? "", /exited with code 3/)
    api.restartWith(info(main, "Main"))
    api.restored = info(level, "Level", 2, 1)
    assert.equal(await store.restartHost(), true)
    assert.deepEqual(acts(api), ["restart", "restart", `openScene ${level}`])
    assert.equal(api.autosaveCalls.filter((c) => c === "restoreAutosave").length, 1)
    assert.equal(store.sceneDirty.value, true)
  })

  test("enabling extensions, which restarts the host, keeps the scene too; saying no there changes nothing", async () => {
    const { api, store } = await open(info(level, "Level", 5, 2))
    api.extensionsTrusted = false
    assert.equal(await store.enableExtensions(), false)
    await settle()
    assert.deepEqual([acts(api), api.asked], [[], []])
    assert.equal(store.scene.value?.path, level)
    api.restartWith(info(main, "Main"))
    api.restored = info(level, "Level", 2, 1)
    api.project.enableExtensions = async () => {
      await api.host.restart()
      return true
    }
    assert.equal(await store.enableExtensions(), true)
    assert.deepEqual(acts(api), ["restart", `openScene ${level}`])
  })
})
