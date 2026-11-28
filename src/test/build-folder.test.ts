// "Open containing folder after build" in the main process: the runner over a fake child, its updates given to the opener
// as main.ts gives them, and a fake shell. What is opened (the package folder, or the archive in its folder), when (once,
// only after a Build that asked and succeeded), and a failure to open said in the build's log.
import { test, describe } from "node:test"
import * as assert from "node:assert/strict"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { EventEmitter, once } from "node:events"
import { PassThrough } from "node:stream"
import type { ChildProcess } from "node:child_process"
import type { BuildRequest, BuildResult, BuildState, BuildUpdate } from "../shared/api"
import { InitialBuildState } from "../shared/api"
import { N2BuildRunner } from "../main/n2build-runner"
import { BuildFolderOpener, type FolderShell } from "../main/build-ipc"

/** A package folder and an archive beside it, really on disk */
function built(): { output: string; archive: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "built-"))
  const output = path.join(dir, "My Game")
  const archive = path.join(dir, "My Game.zip")
  fs.mkdirSync(output)
  fs.writeFileSync(archive, "zip")
  return { output, archive }
}

type FakeChild = EventEmitter & { stdout: PassThrough; stderr: PassThrough }

function rig(shellOver: Partial<FolderShell> = {}) {
  /** What the shell was asked to do */
  const shown: string[] = []
  const shell: FolderShell = {
    openPath: async (folder) => {
      shown.push(`openPath ${folder}`)
      return ""
    },
    showItemInFolder: (file) => void shown.push(`showItemInFolder ${file}`),
    ...shellOver,
  }
  let child: FakeChild | null = null
  const updates: BuildUpdate[] = []
  const handled: Promise<void>[] = []
  const opener = new BuildFolderOpener({ shell, warn: (id, text) => runner.warn(id, text) })
  const runner: N2BuildRunner = new N2BuildRunner({
    spawn: () => {
      child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() })
      return child as unknown as ChildProcess
    },
    killTree: () => {},
    onUpdate: (update) => {
      updates.push(update)
      handled.push(opener.update(update))
    },
  })
  /** n2build prints its result (when it has one) */
  const print = async (result: Omit<BuildResult, "type">): Promise<void> => {
    const read = once(child!.stdout, "data")
    child!.stdout.write(`${JSON.stringify({ type: "result", ...result })}\n`)
    await read
  }
  /** n2build ends, and whatever the opener does about it is done */
  const end = async (code = 0): Promise<void> => {
    child!.emit("close", code, null)
    await Promise.all(handled)
  }
  const build = async (request: BuildRequest, result: Omit<BuildResult, "type">): Promise<void> => {
    runner.start("/n2build.mjs", request, "/p")
    await print(result)
    await end(result.ok ? 0 : 1)
  }
  const warnings = (): string[] => updates.flatMap((u) => u.events.flatMap((e) => (e.type === "warning" ? [e.text] : [])))
  return { runner, opener, shown, updates, warnings, print, end, build }
}

const asked: BuildRequest = { target: "windows", run: false, openFolder: true }

describe("opening the folder after a build", () => {
  test("a Build that asked opens the package folder, only once it has succeeded, and once", async () => {
    const { output } = built()
    const r = rig()
    r.runner.start("/n2build.mjs", asked, "/p")
    await r.print({ ok: true, output })
    assert.deepEqual(r.shown, [], "n2build is still running")
    await r.end()
    assert.equal(r.runner.state.status, "succeeded")
    assert.deepEqual(r.shown, [`openPath ${output}`])
    // Anything that says the same build succeeded again opens nothing more
    await r.opener.update({ state: r.runner.state, events: [] })
    r.runner.warn(r.runner.state.id, "something else")
    assert.deepEqual(r.shown, [`openPath ${output}`])
    assert.deepEqual(r.warnings(), ["something else"])
    // The next build is another one
    await r.build(asked, { ok: true, output })
    assert.equal(r.shown.length, 2)
  })

  test("with an archive, the archive is shown in its folder and nothing is opened", async () => {
    const { output, archive } = built()
    const r = rig()
    await r.build({ ...asked, archive: "zip" }, { ok: true, output, archive })
    assert.deepEqual(r.shown, [`showItemInFolder ${archive}`])
    assert.deepEqual(r.warnings(), [])
  })

  test("turned off, nothing is opened", async () => {
    const { output } = built()
    const r = rig()
    await r.build({ target: "windows", run: false }, { ok: true, output })
    await r.build({ target: "windows", run: false, openFolder: false }, { ok: true, output })
    assert.deepEqual(r.shown, [])
  })

  test("a failed build opens nothing, with a result or without one", async () => {
    const { output } = built()
    const r = rig()
    await r.build(asked, { ok: false, output, error: "The build failed" })
    assert.equal(r.runner.state.status, "failed")
    r.runner.start("/n2build.mjs", asked, "/p")
    await r.end(3)
    assert.equal(r.runner.state.status, "failed")
    assert.deepEqual(r.shown, [])
    assert.deepEqual(r.warnings(), [])
  })

  test("a cancelled build opens nothing, even when its result had already said it was built", async () => {
    const { output } = built()
    const r = rig()
    r.runner.start("/n2build.mjs", asked, "/p")
    await r.print({ ok: true, output })
    r.runner.cancel()
    await r.end()
    assert.equal(r.runner.state.status, "cancelled")
    assert.deepEqual(r.shown, [])
  })

  test("Build and Run opens nothing when the game ends", async () => {
    const { output } = built()
    const r = rig()
    await r.build({ target: "windows", run: true }, { ok: true, output })
    assert.equal(r.runner.state.status, "succeeded")
    assert.throws(() => r.runner.start("/n2build.mjs", { ...asked, run: true }, "/p"), /not Build and Run/)
    // The opener refuses it too
    const state: BuildState = { ...InitialBuildState, status: "succeeded", id: 9, request: { ...asked, run: true }, result: { type: "result", ok: true, output } }
    await r.opener.update({ state, events: [] })
    assert.deepEqual(r.shown, [])
  })

  test("only an existing folder is opened: a file would be launched", async () => {
    const { output, archive } = built()
    const relative = path.basename(output)
    for (const [result, expected] of [
      [{ ok: true, output: archive }, `Not a folder: ${archive}`],
      [{ ok: true, output: path.join(output, "gone") }, "ENOENT"],
      [{ ok: true, output: relative }, `Not a full path: ${relative}`],
      [{ ok: true }, "n2build reported no output path"],
      // A missing archive is not silently ignored, and the folder is not opened instead
      [{ ok: true, output, archive: `${archive}.gone` }, "ENOENT"],
      [{ ok: true, output, archive: output }, `Not a file: ${output}`],
    ] as const) {
      const r = rig()
      await r.build(asked, result)
      assert.deepEqual(r.shown, [], expected)
      assert.equal(r.warnings().length, 1, expected)
      assert.ok(r.warnings()[0].startsWith("Couldn't open the containing folder: "), r.warnings()[0])
      assert.ok(r.warnings()[0].includes(expected), r.warnings()[0])
      assert.equal(r.runner.state.status, "succeeded", "the build did not fail")
    }
  })

  test("a shell that can't open is said in the build log, and the build stays succeeded", async () => {
    const { output, archive } = built()
    const refused = rig({ openPath: async () => "No application can open it" })
    await refused.build(asked, { ok: true, output })
    assert.deepEqual(refused.warnings(), ["Couldn't open the containing folder: No application can open it"])
    assert.equal(refused.runner.state.status, "succeeded")
    assert.equal(refused.updates.at(-1)?.state.status, "succeeded")

    const threw = rig({
      showItemInFolder: () => {
        throw new Error("no file manager")
      },
    })
    await threw.build({ ...asked, archive: "zip" }, { ok: true, output, archive })
    assert.deepEqual(threw.warnings(), ["Couldn't open the containing folder: no file manager"])
    assert.equal(threw.runner.state.status, "succeeded")
  })

  test("a late warning about an older build is not put in a newer build's log", async () => {
    const r = rig()
    await r.build({ target: "web", run: false }, { ok: true })
    r.runner.start("/n2build.mjs", { target: "web", run: false }, "/p")
    r.runner.warn(1, "too late")
    assert.deepEqual(r.warnings(), [])
    await r.end(1)
  })
})
