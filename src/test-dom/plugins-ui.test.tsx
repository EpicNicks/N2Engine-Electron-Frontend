/// <reference path="../renderer/globals.d.ts" />
import "./setup"
import { test, describe, afterEach } from "node:test"
import * as assert from "node:assert/strict"
import { cleanup, screen, waitFor } from "@testing-library/preact"
import userEvent from "@testing-library/user-event"
import { signal } from "@preact/signals-core"
import type { PluginsInfo } from "../protocol/protocol.generated"
import { InitialPlayState, PlayState, PluginTrustState } from "../shared/api"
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
  options: { trust?: PluginTrustState; mode?: "local" | "remote"; report?: PluginsInfo; play?: Partial<PlayState> } = {}
) {
  const api = new FakeApi()
  let reads = 0
  api.info = serverInfo({ capabilities: ["plugins"] })
  api.engine.getPlugins = async () => {
    reads++
    return options.report ?? { allowed: false, gate: "notAllowed", reason: "r", plugins: [] }
  }
  const store = new EditorStore(api, { timers: new FakeTimers(), now: () => 0 })
  api.pushHost({ status: "running", mode: options.mode ?? "local", launch: 1, projectPath: "C:\\P", pluginTrust: options.trust })
  api.pushConnection(true)
  await settle()
  const play = { state: signal<PlayState>({ ...InitialPlayState, ...options.play }) } as unknown as PlayController
  renderWithApp(
    <>
      <PluginsBanner />
      <PluginsSection model={undefined as never} def={undefined as never} />
    </>,
    { store, play }
  )
  return { api, store, user: userEvent.setup(), reads: () => reads }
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

  test("the section is registered in Project Settings", () => {
    assert.equal(settingsSections.get("plugins")?.title, "Native plugins")
  })
})
