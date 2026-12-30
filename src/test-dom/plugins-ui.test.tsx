/// <reference path="../renderer/globals.d.ts" />
import "./setup"
import { test, describe, afterEach } from "node:test"
import * as assert from "node:assert/strict"
import { cleanup, screen, waitFor } from "@testing-library/preact"
import userEvent from "@testing-library/user-event"
import { signal } from "@preact/signals-core"
import type { PluginsInfo } from "../protocol/protocol.generated"
import { BuildUpdate, InitialBuildState, InitialPlayState, OfficialPluginRepository, PlayState, PluginStoreApi, PluginTrustState } from "../shared/api"
import { PluginBuildModel } from "../renderer/plugin-build-state"
import { PluginStoreModel } from "../renderer/plugin-store-state"
import { EditorStore } from "../renderer/store"
import type { PlayController } from "../renderer/play-controller"
import { PluginsBanner, PluginsSection } from "../renderer/plugins-ui"
import { settingsSections } from "../renderer/project-settings-sections"
import { FakeApi, FakeTimers, settle } from "../test/fake-store-api"
import { serverInfo } from "../test/fake-extensions"
import { renderWithApp } from "./helpers"

const trust = (over: Partial<PluginTrustState> = {}): PluginTrustState => ({
  plugins: ["fast", "paths"],
  answer: "declined",
  hostAllowed: false,
  ...over,
})

const remoteReport: PluginsInfo = {
  allowed: false,
  gate: "notAllowed",
  reason: "the host was started without --allow-plugins",
  plugins: [{ name: "fast", loaded: false, reason: "the host was started without --allow-plugins" }],
}

afterEach(() => cleanup())

async function mount(
  options: { trust?: PluginTrustState; mode?: "local" | "remote"; report?: PluginsInfo; play?: Partial<PlayState>; playing?: string; store?: Partial<PluginStoreApi>; changes?: boolean; role?: string } = {}
) {
  const api = new FakeApi()
  let reads = 0
  api.info = serverInfo({ capabilities: ["plugins", ...(options.changes ? ["pluginStore"] : [])], ...(options.role === undefined ? {} : { role: options.role }) })
  api.engine.getPlugins = async () => {
    reads++
    return options.report ?? { allowed: false, gate: "notAllowed", reason: "r", plugins: [] }
  }
  const store = new EditorStore(api, { timers: new FakeTimers(), now: () => 0 })
  api.pushHost({ status: "running", mode: options.mode ?? "local", launch: 1, projectPath: "C:\\P", pluginTrust: options.trust })
  api.pushConnection(true)
  await settle()
  store.projectPath.value = "C:\\P"
  const play = { state: signal<PlayState>({ ...InitialPlayState, ...options.play }) } as unknown as PlayController
  let push: (update: BuildUpdate) => void = () => {}
  const builds: string[] = []
  const pluginBuild = new PluginBuildModel({
    api: {
      state: () => InitialBuildState,
      onUpdate: (listener) => void (push = listener),
      start: async () => {
        builds.push("start")
        const state = { ...InitialBuildState, status: "running" as const, id: builds.length }
        push({ state, events: [] })
        return state
      },
      cancel: async () => InitialBuildState,
      openSource: async ({ file, line }) => void builds.push(`open ${file}:${line}`),
    },
    mode: signal(options.mode ?? "local"),
    projectPath: signal("C:\\P"),
    trust: store.pluginTrust,
    busy: store.busy,
    playing: signal(null),
    restartHost: () => store.restartHost(),
    showMessages: () => {},
    note: () => {},
    onError: (what, e) => store.reportError(what, e),
  })
  const asked: unknown[] = []
  const pluginStore = new PluginStoreModel({
    api: {
      list: async () => [],
      available: async () => [],
      add: async (request) => {
        asked.push(request)
        return { name: "ads", version: "1.1", changed: true }
      },
      cancel: async () => {},
      remove: async (name) => {
        asked.push(name)
        return { name, changed: true }
      },
      ...options.store,
    },
    playing: signal(options.playing ?? null),
    project: store.projectPath,
    remote: store.remote,
    restartHost: () => store.restartHost(),
    note: () => {},
  })
  renderWithApp(
    <>
      <PluginsBanner />
      <PluginsSection model={undefined as never} def={undefined as never} />
    </>,
    { store, play, pluginBuild, pluginStore }
  )
  return { api, store, pluginStore, user: userEvent.setup(), reads: () => reads, builds, asked, push: (update: BuildUpdate) => push(update) }
}

const banner = () => document.querySelector(".plugins-banner")
const text = () => document.body.textContent ?? ""

describe("native plugins in the page", () => {
  test("declined: the banner says why they are off, and its button asks the main process", async () => {
    const t = await mount({ trust: trust() })
    assert.match(banner()?.textContent ?? "", /2 native plugins \(fast, paths\), which are off: you didn't allow them/)
    await t.user.click(screen.getAllByRole("button", { name: "Plugin permission..." })[0])
    await waitFor(() => assert.ok(t.api.calls.includes("reviewPluginTrust")))
  })

  test("the section shows the answer and the list, and offers the question even when allowed", async () => {
    const t = await mount({ trust: trust({ answer: "allowed", hostAllowed: true }) })
    assert.equal(banner(), null)
    assert.match(text(), /Your answer\s*Allowed/)
    assert.match(text(), /asked again when the plugin list changes, not when the\s+library files do/)
    await t.user.click(screen.getByRole("button", { name: "Plugin permission..." }))
    await waitFor(() => assert.ok(t.api.calls.includes("reviewPluginTrust")))
  })

  test("the first plugin moves the section to another place, which still says what was done", async () => {
    const t = await mount()
    await t.user.type(screen.getByLabelText("Git address"), "https://example.com/ads.git")
    await t.user.click(screen.getByRole("button", { name: "Add..." }))
    await waitFor(() => assert.match(text(), /Added ads 1\.1/))
    t.api.pushHost({ pluginTrust: trust() })
    await waitFor(() => assert.match(text(), /Your answer/))
    assert.match(text(), /Added ads 1\.1/)
    t.store.projectPath.value = "C:/Other"
    await waitFor(() => assert.doesNotMatch(text(), /Added ads/))
  })

  test("Build and reload: a mistake is listed with its place, which opens the file; a remote project has no button", async () => {
    const t = await mount({ trust: trust({ answer: "allowed", hostAllowed: true }) })
    await t.user.click(screen.getByRole("button", { name: "Build and reload" }))
    await waitFor(() => assert.ok(screen.getByRole("button", { name: "Cancel" })))
    assert.equal((screen.getByRole("button", { name: "Build and reload" }) as HTMLButtonElement).disabled, true)
    t.push({
      state: { ...InitialBuildState, status: "failed", id: 1, message: "failed" },
      events: [{ type: "diagnostic", plugin: "fast", severity: "error", file: "plugins/fast/a.cs", line: 3, column: 7, code: "CS1002", message: "; expected" }],
    })
    await waitFor(() => assert.match(document.querySelector(".plugin-messages")?.textContent ?? "", /a\.cs\(3,7\): error CS1002: ; expected/))
    assert.match(text(), /Not built: 1 error\. The version from before stays loaded/)
    await t.user.click(screen.getByRole("button", { name: "plugins/fast/a.cs(3,7)" }))
    assert.deepEqual(t.builds, ["start", "open plugins/fast/a.cs:3"])
    assert.ok(!t.api.calls.includes("restart"))
    cleanup()
    await mount({ mode: "remote", report: remoteReport })
    assert.equal(screen.queryByRole("button", { name: "Build and reload" }), null)
    assert.match(text(), /built on its host, by whoever runs it/)
  })

  test("a dismissed notice stays away", async () => {
    const t = await mount({ trust: trust() })
    await t.user.click(screen.getByRole("button", { name: "Dismiss" }))
    await waitFor(() => assert.equal(banner(), null))
  })

  test("an answer the editor's host wasn't started with: the banner offers Restart host", async () => {
    const t = await mount({ trust: trust({ answer: "allowed", hostAllowed: false }) })
    assert.match(banner()?.textContent ?? "", /allowed, but the editor's host was started before that/)
    assert.match(text(), /The editor's host\s*Started without them/)
    await t.user.click(screen.getByRole("button", { name: "Restart host" }))
    await waitFor(() => assert.ok(t.api.calls.includes("restart")))
  })

  test("the editor's host's own report is shown in the section", async () => {
    await mount({
      trust: trust({ answer: "allowed", hostAllowed: true }),
      report: { allowed: true, gate: "open", reason: "", plugins: [{ name: "fast", loaded: true, version: "3.1" }] },
    })
    await waitFor(() => assert.match(text(), /fast 3\.1: loaded/))
    assert.match(text(), /Started with them allowed/)
  })

  test("a game's report is shown, with what it left out", async () => {
    await mount({
      trust: trust({ answer: "allowed", hostAllowed: true }),
      play: {
        status: "playing",
        plugins: {
          allowed: true,
          gate: "open",
          reason: "",
          plugins: [
            { name: "fast", loaded: true, version: "1.0" },
            { name: "paths", loaded: false, reason: "no library <b>here</b>" },
          ],
        },
      },
    })
    assert.match(banner()?.textContent ?? "", /left out native plugins\. paths: no library <b>here<\/b>/)
    assert.match(text(), /fast 1\.0: loaded/)
    assert.equal(document.querySelector("b"), null, "a reason is shown as text")
  })

  test("a project that lists none shows no banner", async () => {
    await mount({})
    assert.equal(banner(), null)
    assert.match(text(), /lists no native plugins/)
  })

  test("a remote engine: the host's report, no question and no button for it", async () => {
    const t = await mount({ mode: "remote", report: remoteReport })
    await waitFor(() => assert.match(banner()?.textContent ?? "", /remote host loads none/))
    assert.match(text(), /Started with --allow-plugins\s*No/)
    assert.match(text(), /never turns it on/)
    assert.equal(screen.queryByRole("button", { name: "Plugin permission..." }), null)
    assert.ok(t.reads() >= 1)
    assert.ok(!t.api.calls.includes("reviewPluginTrust"))
  })

  test("adding by address: the texts go to the main process, and the host starts again with the new list", async () => {
    const t = await mount({})
    await waitFor(() => assert.equal((screen.getByLabelText("Git address") as HTMLInputElement).disabled, false))
    const add = screen.getByRole("button", { name: "Add..." }) as HTMLButtonElement
    assert.equal(add.disabled, true)
    await t.user.type(screen.getByLabelText("Git address"), "https://example.com/ads.git")
    await t.user.type(screen.getByLabelText("Version"), "1.1")
    await t.user.click(add)
    await waitFor(() => assert.ok(t.api.calls.includes("restart")))
    assert.deepEqual(t.asked, [{ source: "https://example.com/ads.git", version: "1.1", folder: "", name: "" }])
    await waitFor(() => assert.match(text(), /Added ads 1\.1\. Nothing was built yet\./))
  })

  test("the list: an update only for a plugin that came from it, no Remove for one added by hand", async () => {
    const t = await mount({
      store: {
        list: async () => [
          { name: "ads", state: "as-added", listed: true, version: "1.0", source: OfficialPluginRepository },
          { name: "other", state: "changed", listed: true, version: "1.0", source: "https://example.com/other.git" },
          { name: "mine", state: "by-hand", listed: true },
        ],
        available: async () => ["ads", "other", "new"].map((name) => ({ name, latest: "1.1", description: "<b>x</b>" })),
      },
    })
    await waitFor(() => assert.match(text(), /other: 1\.0, changed since it was added/))
    await t.user.click(screen.getByRole("button", { name: "Show the N2Engine plugin list" }))
    await waitFor(() => assert.ok(screen.getByRole("button", { name: "Add new" })))
    assert.equal(document.querySelector("b"), null)
    assert.equal(screen.queryByRole("button", { name: "Add ads" }), null)
    assert.equal(screen.getAllByRole("button", { name: /^Update/ }).length, 1)
    assert.equal(screen.queryByRole("button", { name: "Remove mine" }), null)
    await t.user.click(screen.getByRole("button", { name: "Update to 1.1..." }))
    await waitFor(() => assert.deepEqual(t.asked, [{ source: "ads", version: "1.1" }]))
  })

  test("a no changes nothing; a running game is not ended; an error is shown", async () => {
    const no = await mount({ store: { add: async () => null } })
    const add = async (t: typeof no) => {
      await waitFor(() => assert.equal((screen.getByLabelText("Git address") as HTMLInputElement).disabled, false))
      await t.user.type(screen.getByLabelText("Git address"), "ads")
      await t.user.click(screen.getByRole("button", { name: "Add..." }))
      await settle()
    }
    await add(no)
    assert.ok(!no.api.calls.includes("restart"))
    assert.equal((screen.getByLabelText("Git address") as HTMLInputElement).value, "ads")
    cleanup()
    const playing = await mount({ playing: "play" })
    await add(playing)
    await waitFor(() => assert.match(screen.getByRole("alert").textContent ?? "", /Stop the game first/))
    assert.deepEqual(playing.asked, [])
  })

  test("a remote project: the plugins of its host's list by name, no address, no restart, and what is left to do there", async () => {
    const t = await mount({
      mode: "remote",
      report: remoteReport,
      changes: true,
      playing: "play",
      store: {
        list: async () => [{ name: "ads", state: "interrupted", listed: true, version: "1.0" }],
        available: async () => [{ name: "ads", latest: "1.1" }],
        add: async ({ source, version }) => ({ name: source, version, changed: true, onHost: "The host loads no plugins." }),
      },
    })
    await waitFor(() => assert.match(text(), /ads: 1\.0, a change of it was cut off/))
    assert.match(text(), /full access to the host's machine/)
    assert.equal(screen.queryByLabelText("Git address"), null)
    await t.user.click(screen.getByRole("button", { name: "Show the host's plugin list" }))
    await t.user.click(await screen.findByRole("button", { name: "Add ads" }))
    await waitFor(() => assert.match(text(), /Added ads 1\.1\. Nothing was built yet\. The host loads no plugins\./))
    assert.ok(!t.api.calls.includes("restart"))
  })

  test("a list that is read again clears the error of the read before, and only that", async () => {
    let fails = true
    const t = await mount({
      store: {
        list: async () => {
          if (fails) throw new Error("n2build was not found")
          return []
        },
        remove: async () => Promise.reject(new Error("In use")),
      },
    })
    await waitFor(() => assert.match(screen.getByRole("alert").textContent ?? "", /was not found/))
    fails = false
    await t.pluginStore.refresh()
    await waitFor(() => assert.match(text(), /None\./))
    assert.equal(t.pluginStore.error.value, null)
    await t.pluginStore.remove("ads")
    await t.pluginStore.refresh()
    assert.equal(t.pluginStore.error.value, "In use")
  })

  test("a remote project: a host's own repository, a list that can't be read, a change that was stopped", async () => {
    const lists = [new Error("The host was started without --allow-plugin-changes"), [{ name: "ads", state: "as-added" as const, listed: true, version: "1.0", source: "another repository" }], []]
    const t = await mount({
      mode: "remote",
      report: remoteReport,
      changes: true,
      store: {
        list: async () => {
          const next = lists.shift() ?? []
          if (next instanceof Error) throw next
          return next
        },
        available: async () => [{ name: "ads", latest: "1.1" }],
        add: async () => Promise.reject(new Error("Stopped.")),
        remove: async () => Promise.reject(new Error("Connection closed")),
      },
    })
    await waitFor(() => assert.match(screen.getByRole("alert").textContent ?? "", /--allow-plugin-changes/))
    assert.match(text(), /Unknown\./)
    assert.doesNotMatch(text(), /None\./)
    await t.user.click(screen.getByRole("button", { name: "Show the host's plugin list" }))
    await t.user.click(await screen.findByRole("button", { name: "Add ads" }))
    // Read again after a failure
    await t.user.click(await screen.findByRole("button", { name: "Update to 1.1..." }))
    await waitFor(() => assert.match(text(), /None\./))
    assert.match(screen.getByRole("alert").textContent ?? "", /Stopped/)
  })

  test("a remote host: an older one and a user who is no admin are told so", async () => {
    await mount({ mode: "remote", report: remoteReport })
    assert.match(text(), /older than protocol 1\.53\.0/)
    cleanup()
    await mount({ mode: "remote", report: remoteReport, changes: true, role: "editor" })
    assert.match(text(), /Only an admin of the host/)
    assert.equal(screen.queryByRole("button", { name: "Show the host's plugin list" }), null)
  })

  test("the section is registered in Project Settings", () => {
    assert.equal(settingsSections.get("plugins")?.title, "Native plugins")
  })
})
