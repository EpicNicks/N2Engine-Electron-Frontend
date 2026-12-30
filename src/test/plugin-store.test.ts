// Adding and removing the project's native plugins from the editor, in the main process: what n2build is given, what the
// user is shown before anything changes, and when nothing may.
import { test, describe } from "node:test"
import * as assert from "node:assert/strict"
import type { IpcMain } from "electron"
import { addArguments, addQuestion, checkAddRequest, parseAvailable, parseInstalled, parsePreview, registerPluginStoreIpc, removeQuestion, shown, type PluginStoreQuestion } from "../main/plugin-store"
import { Channels, HostState, IpcResult } from "../shared/api"

type Handler = (event: unknown, ...args: unknown[]) => Promise<IpcResult<unknown>>
const Commit = "a".repeat(40)
const url = "https://example.com/ads.git"
const preview = { type: "result", ok: true, dryRun: true, name: "ads", version: "1.0", commit: Commit, source: url, licence: "MIT", unchanged: false, settings: {}, libraries: [] }

function setup(options: { host?: Partial<HostState>; answers?: boolean[]; results?: Record<string, unknown>[]; knows?: boolean; building?: boolean; looked?: (cancel: () => void) => void; whileAsked?: (t: { host: HostState }) => void } = {}) {
  const handlers = new Map<string, Handler>()
  const sender = { mainFrame: { url: "file:///page.html" } }
  const t = {
    host: { status: "running", mode: "local", launch: 1, projectPath: "/game", message: null, ...options.host } as HostState,
    ran: [] as string[][],
    asked: [] as PluginStoreQuestion[],
  }
  const answers = [...(options.answers ?? [])]
  const results = [...(options.results ?? [preview, { ok: true }])]
  const store: ReturnType<typeof registerPluginStoreIpc> = registerPluginStoreIpc({ handle: (channel: string, handler: Handler) => handlers.set(channel, handler) } as unknown as IpcMain, {
    page: { url: "file:///page.html", getEditor: () => sender as never },
    hostState: () => t.host,
    locate: () => ({ path: "/n2build.mjs", source: "setting", problem: null }),
    runner: {
      knows: async () => options.knows ?? true,
      answer: async (_script, args) => {
        t.ran.push(args)
        options.looked?.(() => store.shutdown())
        return results.shift() ?? { ok: true }
      },
    },
    building: () => options.building ?? false,
    ask: async (question) => {
      t.asked.push(question)
      assert.equal(store.changing(), true, "no build starts while a question is open")
      options.whileAsked?.(t)
      return answers.shift() ?? false
    },
  })
  const call = async (channel: string, ...args: unknown[]): Promise<unknown> => {
    const result = await handlers.get(channel)!({ sender, senderFrame: sender.mainFrame }, ...args)
    assert.equal(store.changing(), false)
    return result.ok ? result.value : result.error
  }
  return { t, add: (request: unknown) => call(Channels.pluginStoreAdd, request), remove: (name: unknown) => call(Channels.pluginStoreRemove, name) }
}

describe("adding a plugin", () => {
  test("a dry run, the question with the address and the commit, and then only that commit", async () => {
    const s = setup({ answers: [true] })
    assert.deepEqual(await s.add({ source: url }), { name: "ads", version: "1.0", changed: true })
    const base = ["plugins", "add", url, "--project", "/game", "--json"]
    assert.deepEqual(s.t.ran, [[...base, "--dry-run"], [...base, `--version=${Commit}`, "--expect-commit", Commit, "--expect-folder="]])
    assert.match(s.t.asked[0].detail, new RegExp(`From: ${url}\nVersion: 1\\.0\nCommit: ${Commit}\nLicence: MIT`))
    assert.match(s.t.asked[0].detail, /native code.*full access to this computer/s)
  })

  test("no, another project meanwhile, a build, a remote project, an older n2build: nothing is added", async () => {
    const no = setup({ answers: [false] })
    assert.equal(await no.add({ source: "ads" }), null)
    assert.equal(no.t.ran.length, 1)
    const other = setup({ answers: [true], whileAsked: (t) => (t.host = { ...t.host, projectPath: "/other" }) })
    assert.match(String(await other.add({ source: "ads" })), /another project is open/)
    assert.equal(other.t.ran.length, 1)
    for (const [options, why] of [
      [{ building: true }, /A build is running/],
      [{ host: { mode: "remote" } }, /on its host/],
      [{ host: { projectPath: null } }, /Open a project/],
      [{ knows: false }, /newer engine/],
    ] as const) {
      const s = setup({ ...options, answers: [true] } as never)
      assert.match(String(await s.add({ source: "ads" })), why)
      assert.deepEqual(s.t.ran, [], "an older n2build adds in spite of --dry-run")
    }
  })

  test("a result that is no dry run's is never taken for one, and what the project has already asks nothing", async () => {
    const odd = setup({ answers: [true], results: [{ ok: true, plugin: "ads" }] })
    assert.match(String(await odd.add({ source: "ads" })), /did not say what it would add/)
    const same = setup({ results: [{ ...preview, unchanged: true }] })
    assert.deepEqual(await same.add({ source: "ads" }), { name: "ads", version: "1.0", changed: false })
    assert.deepEqual(same.t.asked, [])
    const failed = setup({ results: [{ ok: false, error: "no plugin 'ads'" }] })
    assert.equal(await failed.add({ source: "ads" }), "no plugin 'ads'")
  })

  test("the page's texts are single arguments, and none is an option", () => {
    assert.deepEqual(checkAddRequest({ source: ` ${url} `, version: "", folder: "a", name: undefined, other: 1 }), { source: url, folder: "a" })
    for (const bad of [null, {}, { source: "" }, { source: "--force" }, { source: 1 }, { source: "a\nb" }, { source: "a", version: "x".repeat(3000) }]) assert.throws(() => checkAddRequest(bad))
    assert.deepEqual(addArguments({ source: "ads", version: "1.0", folder: "--x", name: "n" }, "/g", { commit: Commit, folder: "x" }), ["plugins", "add", "ads", "--project", "/g", "--json", "--folder=--x", "--name=n", "--version=1.0", "--expect-commit", Commit, "--expect-folder=x"])
    assert.ok(!addArguments({ source: "ads" }, "/g", { commit: Commit }).some((arg) => arg.startsWith("--version")), "a name has versions, not commits")
  })

  test("the dialog: other people's text can't hide or reorder what it says", () => {
    assert.equal(shown("a\u202Eb\nc\u200Bd \u00A0   e"), "a b c d e")
    assert.equal(shown("x".repeat(400)).length, 83)
    const replaced = addQuestion(parsePreview({ ...preview, replaces: { source: "https://example.com/old.git", version: "1.0" } }))
    assert.match(replaced.message, /^Replace .* from another place\?$/)
    assert.match(replaced.detail, /In place of: version 1\.0 from https:\/\/example\.com\/old\.git\n/)
    assert.equal(replaced.button, "Replace")
    assert.throws(() => parsePreview({ ...preview, source: `https://example.com/${"x".repeat(400)}` }), /too long/)
    const question = addQuestion(parsePreview({ ...preview, updatedFrom: "0.9", licence: "MIT\nCommit: 0", settings: { appId: { description: "The id" }, note: { optional: true } }, libraries: ["a:b:1"] }))
    assert.match(question.message, /from 0\.9 to 1\.0/)
    assert.match(question.detail, /Licence: MIT Commit: 0\n/)
    assert.match(question.detail, /appId: The id\n {2}note \(optional\)/)
    assert.match(question.detail, /Android libraries:\n {2}a:b:1/)
    assert.throws(() => parsePreview({ ...preview, commit: "abc" }))
  })
})

test("a cancelled look opens no question, even when n2build had answered already", async () => {
  const s = setup({ answers: [true], looked: (cancel) => cancel() })
  assert.equal(await s.add({ source: "ads" }), null)
  assert.deepEqual([s.t.asked.length, s.t.ran.length], [0, 1])
})

describe("removing a plugin", () => {
  test("asks; a second time before it deletes files that were changed", async () => {
    const s = setup({ answers: [true], results: [{ ok: true }] })
    assert.deepEqual(await s.remove("ads"), { name: "ads", changed: true })
    assert.deepEqual(s.t.ran, [["plugins", "remove", "ads", "--project", "/game", "--json"]])
    const changed = { ok: false, error: "plugins/ads has files that were changed (a.c): move them away, or pass --force to delete them too" }
    const kept = setup({ answers: [true, false], results: [changed] })
    assert.equal(await kept.remove("ads"), null)
    assert.equal(kept.t.ran.length, 1)
    assert.match(kept.t.asked[1].detail, /^plugins\/ads has files that were changed \(a\.c\)\n/)
    const forced = setup({ answers: [true, true], results: [changed, { ok: true }] })
    await forced.remove("ads")
    assert.equal(forced.t.ran[1].at(-1), "--force")
    for (const bad of ["-x", "../a", "", 1]) assert.match(String(await setup().remove(bad)), /Name a plugin/)
    assert.equal(removeQuestion("ads", null).button, "Remove")
  })
})

test("lists: only what is of the known shape", () => {
  assert.deepEqual(parseInstalled({ plugins: [{ name: "a", state: "as-added", listed: true, version: "1", source: "s" }, { name: "b", state: "odd" }, 1] }), [{ name: "a", state: "as-added", listed: true, version: "1", source: "s" }])
  assert.deepEqual(parseAvailable({ plugins: [{ name: "a", latest: "1", platforms: ["web", 1] }, { name: "b" }] }), [{ name: "a", latest: "1", platforms: ["web"] }])
  assert.deepEqual([parseInstalled({}), parseAvailable({ plugins: "x" })], [[], []])
})
