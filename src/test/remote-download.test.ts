// Saving the archive of a remote build (frontend issue #102): the person's dialog chooses the file, the bytes go to
// "<file>.part" and are renamed over it when whole, and a failure or a closed dialog leaves nothing under the chosen name.
import { test, describe } from "node:test"
import * as assert from "node:assert/strict"
import { DownloadCancelled, downloadBuildArchive, suggestedName, type DownloadFiles } from "../main/remote-download"
import type { ArtifactSink } from "../main/remote-build"
import { InitialBuildState } from "../shared/api"

class FakeFiles implements DownloadFiles {
  files = new Map<string, number[]>()
  log: string[] = []
  async open(file: string) {
    this.log.push(`open ${file}`)
    const bytes: number[] = []
    this.files.set(file, bytes)
    return {
      write: async (chunk: Uint8Array) => void bytes.push(...chunk),
      close: async () => void this.log.push(`close ${file}`),
    }
  }
  async rename(from: string, to: string): Promise<void> {
    this.log.push(`rename ${from} ${to}`)
    this.files.set(to, this.files.get(from) ?? [])
    this.files.delete(from)
  }
  async remove(file: string): Promise<void> {
    this.log.push(`remove ${file}`)
    this.files.delete(file)
  }
}

/** A runner that feeds the sink what a host would: two chunks of "abcdef", or fails after the first */
function runner(options: { fail?: boolean } = {}) {
  const warnings: string[] = []
  return {
    warnings,
    state: { ...InitialBuildState, id: 3 },
    warn: (_id: number, text: string) => void warnings.push(text),
    download: async (sink: ArtifactSink, progress?: (d: number, t: number) => void) => {
      await sink.begin("game.zip", 6)
      await sink.write(new TextEncoder().encode("abc"))
      progress?.(3, 6)
      if (options.fail) {
        await sink.abort()
        throw new Error("The archive changed on the host while it was downloaded")
      }
      await sink.write(new TextEncoder().encode("def"))
      progress?.(6, 6)
      await sink.finish()
      return { name: "game.zip", size: 6 }
    },
  }
}

describe("downloadBuildArchive", () => {
  test("the dialog gets the host's name as the suggestion; the file appears under the chosen name only when whole", async () => {
    const files = new FakeFiles()
    const asked: string[] = []
    const revealed: string[] = []
    const result = await downloadBuildArchive({
      runner: runner(),
      chooseFile: async (name) => (asked.push(name), "/home/me/out.zip"),
      reveal: (file) => revealed.push(file),
      files,
    })
    assert.deepEqual(result, { saved: "/home/me/out.zip", bytes: 6 })
    assert.deepEqual(asked, ["game.zip"])
    assert.deepEqual(revealed, ["/home/me/out.zip"])
    assert.deepEqual(files.log, ["open /home/me/out.zip.part", "close /home/me/out.zip.part", "rename /home/me/out.zip.part /home/me/out.zip"])
    assert.equal(new TextDecoder().decode(new Uint8Array(files.files.get("/home/me/out.zip")!)), "abcdef")
    assert.equal(files.files.has("/home/me/out.zip.part"), false)
  })

  test("a failure removes the part file and rejects with the reason; nothing was put under the chosen name", async () => {
    const files = new FakeFiles()
    await assert.rejects(
      () => downloadBuildArchive({ runner: runner({ fail: true }), chooseFile: async () => "/x/out.zip", files }),
      /changed on the host/
    )
    assert.equal(files.files.size, 0)
    assert.ok(files.log.includes("remove /x/out.zip.part"))
  })

  test("closing the dialog is not an error: nothing is saved, nothing is written", async () => {
    const files = new FakeFiles()
    const r = runner()
    // The runner here begins the sink, which asks the dialog and gets null: the sink throws DownloadCancelled
    const result = await downloadBuildArchive({ runner: r, chooseFile: async () => null, files })
    assert.deepEqual(result, { saved: null, bytes: 0 })
    assert.deepEqual(files.log, [])
    assert.ok(new DownloadCancelled() instanceof Error)
  })

  test("progress goes to the build's log in tenths, and the end says the size", async () => {
    const r = runner()
    await downloadBuildArchive({ runner: r, chooseFile: async () => "/x/a.zip", files: new FakeFiles() })
    assert.ok(r.warnings.some((w) => /Downloading .*: 50%/.test(w)))
    assert.equal(r.warnings.at(-1), "Saved 6 bytes of game.zip")
  })
})

describe("suggestedName", () => {
  test("only a file name, whatever the host sent", () => {
    assert.equal(suggestedName("game.zip"), "game.zip")
    assert.equal(suggestedName("../../etc/passwd"), "passwd")
    assert.equal(suggestedName("C:\\out\\game.7z"), "game.7z")
    assert.equal(suggestedName(".hidden"), "hidden")
    assert.equal(suggestedName("a\u0000b\nc.zip"), "abc.zip")
    assert.equal(suggestedName(""), "build-archive")
    assert.equal(suggestedName("x".repeat(500)).length, 120)
  })
})
