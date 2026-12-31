// Saving and opening the Profiler panel's captures (src/main/profile-ipc.ts): the person's dialog names the file, never the
// page; only a capture is written or handed over.
import { test, describe } from "node:test"
import * as assert from "node:assert/strict"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import type { IpcMain } from "electron"
import { profileFileName, registerProfileIpc } from "../main/profile-ipc"
import { Channels, type IpcResult } from "../shared/api"

const capture = new TextEncoder().encode("N2PROF\r\nrest")

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "n2-profile-ipc-"))
  const handlers = new Map<string, (...args: unknown[]) => Promise<IpcResult<unknown>>>()
  const frame = { url: "file:///editor/index.html" }
  const ipcMain = { handle: (channel: string, handler: (...args: unknown[]) => Promise<IpcResult<unknown>>) => handlers.set(channel, handler) } as unknown as IpcMain
  const state = { pick: path.join(dir, "a.n2prof") as string | null, offered: [] as Array<string | undefined> }
  const editor = { mainFrame: frame }
  registerProfileIpc(ipcMain, {
    page: { getEditor: () => editor as never, url: frame.url },
    projectPath: () => dir,
    dialogs: {
      save: async (o) => (state.offered.push(o.defaultPath), state.pick),
      open: async (o) => (state.offered.push(o.defaultPath), state.pick),
    },
  })
  const call = (channel: string, ...args: unknown[]) => handlers.get(channel)!({ sender: editor, senderFrame: frame }, ...args)
  return { dir, state, call, done: () => fs.rmSync(dir, { recursive: true, force: true }) }
}

describe("captures as files", () => {
  test("a suggested name is only a name", () => {
    assert.equal(profileFileName("Recording 1"), "Recording 1.n2prof")
    assert.equal(profileFileName("..\\..\\x/y:z.n2prof"), "_.._x_y_z.n2prof")
    assert.equal(profileFileName("..."), "profile.n2prof")
  })

  test("saved and opened again, starting in n2build's folder once it exists", async () => {
    const t = setup()
    try {
      assert.deepEqual(await t.call(Channels.profileSave, capture, "Recording 1"), { ok: true, value: "a.n2prof" })
      assert.equal(t.state.offered[0], path.join(t.dir, "Recording 1.n2prof"))
      fs.mkdirSync(path.join(t.dir, ".n2", "profile"), { recursive: true })
      const opened = (await t.call(Channels.profileOpen)) as { ok: true; value: { name: string; bytes: Uint8Array } }
      assert.equal(opened.value.name, "a.n2prof")
      assert.deepEqual([...opened.value.bytes], [...capture])
      assert.equal(t.state.offered[1], path.join(t.dir, ".n2", "profile"))
    } finally {
      t.done()
    }
  })

  test("what is no capture is neither written nor handed over, and a cancel is null", async () => {
    const t = setup()
    try {
      assert.equal((await t.call(Channels.profileSave, new Uint8Array(20), "x")).ok, false)
      assert.equal((await t.call(Channels.profileSave, "text", "x")).ok, false)
      assert.equal(t.state.offered.length, 0, "no dialog")
      fs.writeFileSync(t.state.pick!, "something else")
      assert.equal((await t.call(Channels.profileOpen)).ok, false)
      t.state.pick = null
      assert.deepEqual(await t.call(Channels.profileOpen), { ok: true, value: null })
    } finally {
      t.done()
    }
  })
})
