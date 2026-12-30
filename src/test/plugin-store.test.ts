// Adding and removing the project's native plugins from the editor, in the main process: what n2build is given, what the
// user is shown before anything changes, and when nothing may.
import { test, describe } from "node:test"
import * as assert from "node:assert/strict"
import type { IpcMain } from "electron"
import { addArguments, addQuestion, checkAddRequest, parseAvailable, parseInstalled, parsePreview, registerPluginStoreIpc, removeQuestion, shown, type PluginStoreQuestion } from "../main/plugin-store"
import { afterOnHost, runOnHost, type RemotePluginClient } from "../main/remote-plugin-store"
import type { PluginStoreInfo } from "../protocol/protocol.generated"
import { validatePluginStoreInfo } from "../protocol/plugin-store"
import { Channels, HostState, IpcResult } from "../shared/api"

type Handler = (event: unknown, ...args: unknown[]) => Promise<IpcResult<unknown>>
const Commit = "a".repeat(40)
const url = "https://example.com/ads.git"
const preview = { type: "result", ok: true, dryRun: true, name: "ads", version: "1.0", commit: Commit, source: url, licence: "MIT", unchanged: false, settings: {}, libraries: [] }

function setup(options: { host?: Partial<HostState>; answers?: boolean[]; results?: Record<string, unknown>[]; knows?: boolean; building?: boolean; looked?: (cancel: () => void) => void; remote?: RemotePluginClient; whileAsked?: (t: { host: HostState }) => void } = {}) {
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
    remote: () => (options.remote === undefined ? null : { client: options.remote, name: "me@host:3000" }),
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
  return { t, list: () => call(Channels.pluginStoreList), add: (request: unknown) => call(Channels.pluginStoreAdd, request), remove: (name: unknown) => call(Channels.pluginStoreRemove, name) }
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
      [{ host: { mode: "remote" } }, /older than protocol 1\.53\.0/],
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

/** A host whose runs end at once with these answers, by action */
function fakeHost(answers: Record<string, Partial<NonNullable<PluginStoreInfo["state"]>>>, info: Partial<PluginStoreInfo> = {}) {
  const sent: string[][] = []
  let id = 0
  let state: PluginStoreInfo["state"]
  const answer = (): PluginStoreInfo => ({ allowed: true, gate: "open", reason: "", loads: true, builds: true, ok: true, ...(state === undefined ? {} : { state }), ...info })
  const client: RemotePluginClient = {
    pluginStoreStart: async (action, name, version) => {
      sent.push([action, name, version])
      if (action === "cancel") state = { ...state!, status: "cancelled" }
      else state = { id: ++id, status: "succeeded", action, name, version, ...answers[action] }
      return answer()
    },
    getPluginStore: async () => answer(),
  }
  return { client, sent }
}

describe("a project on a remote host", () => {
  const remote = { mode: "remote", projectPath: "me@host:3000" } as const
  const hostPreview = { ...preview, source: "https://github.com/EpicNicks/N2Engine-Plugins.git" }

  test("its host gets a name and a version; the question says which machine; n2build is not run here", async () => {
    const host = fakeHost({ preview: { result: hostPreview }, add: { result: { ok: true } }, remove: { result: { ok: true } }, installed: { result: { plugins: [{ name: "ads", state: "interrupted", listed: true }] } } }, { loads: false })
    const s = setup({ host: remote, remote: host.client, answers: [true, true] })
    assert.deepEqual(await s.add({ source: "ads" }), {
      name: "ads",
      version: "1.0",
      changed: true,
      onHost: "The host loads no plugins: whoever runs it starts it with --allow-plugins for that. A build on the host includes it only with --allow-plugins.",
    })
    assert.match(s.t.asked[0].detail, /^On the remote host: me@host:3000\n/)
    assert.match(s.t.asked[0].detail, new RegExp(`Commit: ${Commit}`))
    assert.match(s.t.asked[0].detail, /full access to that machine/)
    assert.deepEqual(await s.remove("ads"), { name: "ads", changed: true, onHost: "" })
    assert.match(s.t.asked[1].detail, /on the remote host me@host:3000/)
    assert.deepEqual(await s.list(), [{ name: "ads", state: "interrupted", listed: true }])
    assert.deepEqual(host.sent, [["preview", "ads", ""], ["add", "ads", "1.0"], ["remove", "ads", ""], ["installed", "", ""]])
    assert.deepEqual(s.t.ran, [])
  })

  test("an address, a no, another connection meanwhile, a closed host: nothing is added", async () => {
    for (const request of [{ source: url }, { source: "ads", folder: "x" }, { source: "ads", name: "y" }]) {
      const host = fakeHost({})
      assert.match(String(await setup({ host: remote, remote: host.client }).add(request)), /by its name in the plugin list/)
      assert.deepEqual(host.sent, [])
    }
    const no = fakeHost({ preview: { result: hostPreview } })
    assert.equal(await setup({ host: remote, remote: no.client, answers: [false] }).add({ source: "ads" }), null)
    const other = fakeHost({ preview: { result: hostPreview } })
    assert.match(String(await setup({ host: remote, remote: other.client, answers: [true], whileAsked: (t) => (t.host = { ...t.host, launch: 2 }) }).add({ source: "ads" })), /another project/)
    for (const host of [no, other]) assert.deepEqual(host.sent, [["preview", "ads", ""]])
    const closed = fakeHost({}, { ok: false, gate: "notAllowed", reason: "The host was started without --allow-plugin-changes" })
    assert.match(String(await setup({ host: remote, remote: closed.client }).add({ source: "ads" })), /--allow-plugin-changes/)
  })

  test("a run is followed to its end, stopped when asked, and never mistaken for another one", async () => {
    const states = ["running", "running", "succeeded"]
    const base: PluginStoreInfo = { allowed: true, gate: "open", reason: "", loads: true, builds: true, ok: true }
    const at = (status: string, id = 4): PluginStoreInfo => ({ ...base, state: { id, status, action: "available", name: "", version: "", result: { plugins: [] } } })
    const pause = async (): Promise<void> => {}
    const slow = { pluginStoreStart: async () => at("running"), getPluginStore: async () => at(states.shift()!) }
    assert.deepEqual((await runOnHost(slow, "available", {}, { pause })).result, { plugins: [] })
    const someoneElse = { pluginStoreStart: async () => at("running"), getPluginStore: async () => at("succeeded", 5) }
    await assert.rejects(runOnHost(someoneElse, "available", {}, { pause }), /did not say how it ended/)
    const failed = { pluginStoreStart: async () => at("running"), getPluginStore: async () => ({ ...base, state: { ...at("failed").state!, error: "no such plugin" } }) }
    await assert.rejects(runOnHost(failed, "available", {}, { pause }), /no such plugin/)
    const stop = new AbortController()
    const sent: string[] = []
    const stopped = { pluginStoreStart: async (action: string) => (sent.push(action), at(action === "cancel" ? "cancelled" : "running")), getPluginStore: async () => at("running") }
    await assert.rejects(runOnHost(stopped, "available", {}, { pause: async () => stop.abort(), signal: stop.signal }), { name: "AbortError" })
    assert.deepEqual(sent, ["available", "cancel"])
  })

  test("a lost connection, another connection, an endless run and a second request", async () => {
    const base: PluginStoreInfo = { allowed: true, gate: "open", reason: "", loads: true, builds: true, ok: true }
    const at = (action: string, status: string): PluginStoreInfo => ({ ...base, state: { id: 1, status, action, name: "", version: "", result: {} } })
    const pause = async (): Promise<void> => {}
    const running = (over: Partial<RemotePluginClient> = {}): RemotePluginClient => ({ pluginStoreStart: async (action) => at(action, "running"), getPluginStore: async () => at("add", "running"), ...over })
    const closed = async (): Promise<never> => Promise.reject(new Error("Connection closed"))
    await assert.rejects(runOnHost(running({ getPluginStore: closed }), "add", {}, { pause }), /^Error: Connection closed\. The host may have done it all the same/)
    await assert.rejects(runOnHost(running({ getPluginStore: closed }), "available", {}, { pause }), /^Error: Connection closed$/)
    await assert.rejects(runOnHost(running(), "add", {}, { pause, lost: () => true }), /connection to the host was lost/)
    await assert.rejects(runOnHost(running({ getPluginStore: async () => at("remove", "succeeded") }), "add", {}, { pause }), /did not say how it ended/)
    let time = 0
    await assert.rejects(runOnHost(running(), "add", {}, { pause: async () => void (time += 60_000), now: () => time }), /did not say how it ended/)
    const long = running({ pluginStoreStart: async (action) => ({ ...base, state: { ...at(action, "succeeded").state!, result: { ok: true, tooLong: true } } }) })
    await assert.rejects(runOnHost(long, "available"), /too long/)
    // One after the other, also after one that failed
    const order: string[] = []
    const client = running({
      pluginStoreStart: async (action) => (order.push(`start ${action}`), at(action, "running")),
      getPluginStore: async () => (order.push("end"), at(order.filter((entry) => entry !== "end").at(-1)!.slice(6), order.length === 2 ? "failed" : "succeeded")),
    })
    const first = assert.rejects(runOnHost(client, "available", {}, { pause }))
    await Promise.all([first, runOnHost(client, "installed", {}, { pause })])
    assert.deepEqual(order, ["start available", "end", "start installed", "end"])
  })

  test("the question names no address that the host does not show", async () => {
    const host = fakeHost({ preview: { result: { ...hostPreview, source: "another repository" } } })
    const s = setup({ host: remote, remote: host.client, answers: [false] })
    await s.add({ source: "ads" })
    assert.match(s.t.asked[0].detail, /From: a repository whose address the host does not show/)
  })

  test("what is still to do on the host, and an answer of another shape", () => {
    const info: PluginStoreInfo = { allowed: true, gate: "open", reason: "", loads: true, builds: true, ok: true }
    assert.match(afterOnHost(info, true), /^The host loads it once its library is there and the host is started again\.$/)
    assert.match(afterOnHost({ ...info, builds: false }, true), /only with --allow-builds\.$/)
    assert.match(afterOnHost(info, false), /until it is started again/)
    assert.deepEqual(validatePluginStoreInfo(info), info)
    for (const bad of [null, {}, { ...info, loads: "yes" }, { ...info, state: { id: "1" } }]) assert.throws(() => validatePluginStoreInfo(bad))
  })
})
