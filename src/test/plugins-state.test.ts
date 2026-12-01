import { test, describe } from "node:test"
import * as assert from "node:assert/strict"
import type { PluginsInfo } from "../protocol/protocol.generated"
import { validatePluginsInfo } from "../protocol/plugins"
import type { PluginTrustState } from "../shared/api"
import { PluginNoticeInput, pluginNames, pluginNotice } from "../renderer/plugins-state"
import { EditorStore } from "../renderer/store"
import { FakeApi, FakeTimers, settle } from "./fake-store-api"
import { serverInfo } from "./fake-extensions"

const trust = (over: Partial<PluginTrustState> = {}): PluginTrustState => ({
  plugins: ["fast", "paths"],
  answer: "allowed",
  hostAllowed: true,
  ...over,
})

const report = (over: Partial<PluginsInfo> = {}): PluginsInfo => ({
  allowed: true,
  gate: "open",
  reason: "",
  plugins: [
    { name: "fast", loaded: true, version: "1.0" },
    { name: "paths", loaded: true, version: "2" },
  ],
  ...over,
})

const closed = (gate: string, reason: string, allowed = false): PluginsInfo =>
  report({ allowed, gate, reason, plugins: [{ name: "fast", loaded: false, reason }] })

const local = (over: Partial<PluginNoticeInput> = {}): PluginNoticeInput => ({
  mode: "local",
  trust: trust(),
  supported: true,
  hostReport: null,
  play: { status: "stopped" },
  ...over,
})

describe("the plugin notice of a local project", () => {
  test("nothing for a project that lists none, or one whose plugins are allowed and fine", () => {
    assert.equal(pluginNotice(local({ trust: null })), null)
    assert.equal(pluginNotice(local()), null)
    assert.equal(pluginNotice(local({ play: { status: "playing", plugins: report() } })), null)
    // The editor's own host loaded them all
    assert.equal(pluginNotice(local({ hostReport: report() })), null)
  })

  test("the editor's host that left plugins out names them and why", () => {
    const left = report({ plugins: [{ name: "paths", loaded: false, reason: "no library plugins/paths/bin/x/paths.dll" }] })
    const notice = pluginNotice(local({ hostReport: left }))
    assert.match(notice!.text, /The editor's host left out native plugins\. paths: no library/)
    assert.equal(notice!.canRestart, false)
  })

  test("an answer the editor's host wasn't started with (given at Play) offers a restart", () => {
    const allowedLater = pluginNotice(local({ trust: trust({ hostAllowed: false }) }))
    assert.match(allowedLater!.text, /allowed, but the editor's host was started before that/)
    assert.equal(allowedLater!.canRestart, true)
    const declinedLater = pluginNotice(local({ trust: trust({ answer: "declined", hostAllowed: true }) }))
    assert.match(declinedLater!.text, /no longer allowed\. The editor's host loaded them when it started/)
    assert.equal(declinedLater!.canRestart, true)
    assert.equal(declinedLater!.canReview, true)
  })

  test("declined or unanswered: says why they are off and offers the question", () => {
    const declined = pluginNotice(local({ trust: trust({ answer: "declined", hostAllowed: false }) }))
    assert.match(declined!.text, /2 native plugins \(fast, paths\), which are off: you didn't allow them/)
    assert.equal(declined!.canReview, true)
    assert.equal(declined!.canRestart, false)
    const none = pluginNotice(local({ trust: trust({ plugins: ["fast"], answer: null, hostAllowed: false }) }))
    assert.match(none!.text, /1 native plugin \(fast\), which is off: the editor has no recorded answer/)
    assert.equal(none!.canReview, true)
    const changed = pluginNotice(local({ trust: trust({ answer: null, listChanged: true, hostAllowed: false }) }))
    assert.match(changed!.text, /which are off: the plugin list changed since your answer/)
    assert.equal(changed!.canReview, true)
  })

  test("an unusable list says why, with nothing to ask", () => {
    const notice = pluginNotice(local({ trust: trust({ plugins: [], listError: "build.plugins: not an array", answer: null }) }))
    assert.match(notice!.text, /build\.plugins: not an array/)
    assert.equal(notice!.canReview, false)
  })

  test("a host older than the capability: allowed plugins still don't load", () => {
    assert.match(pluginNotice(local({ supported: false }))!.text, /older than protocol 1\.37\.0/)
    assert.equal(pluginNotice(local({ supported: null })), null, "not connected: not known")
  })

  test("a game that left plugins out names them and why; a stopped game says nothing", () => {
    const left = report({
      plugins: [
        { name: "fast", loaded: true, version: "1.0" },
        { name: "paths", loaded: false, reason: "no library plugins/paths/bin/windows-x86_64/paths.dll in the project" },
      ],
    })
    for (const status of ["playing", "paused", "exited"] as const) {
      assert.match(pluginNotice(local({ play: { status, plugins: left } }))!.text, /left out.*paths: no library/)
    }
    assert.equal(pluginNotice(local({ play: { status: "stopped", plugins: left } })), null)
  })

  test("allowed after the game started: play again; declined while it runs: it keeps what it loaded", () => {
    const started = pluginNotice(
      local({ play: { status: "playing", plugins: closed("notAllowed", "the host was started without --allow-plugins") } })
    )
    assert.match(started!.text, /without --allow-plugins\. Stop the game and play again/)
    const revoked = pluginNotice(
      local({ trust: trust({ answer: "declined", hostAllowed: false }), play: { status: "playing", plugins: report() } })
    )
    assert.match(revoked!.text, /no longer allowed\. The running game keeps what it loaded/)
  })
})

describe("the plugin notice of a remote engine", () => {
  const remote = (hostReport: PluginsInfo | null): PluginNoticeInput => local({ mode: "remote", trust: null, hostReport })

  test("a host without the flag, or read-only: shows the state and whose choice it is, with nothing to click", () => {
    for (const [gate, reason] of [
      ["notAllowed", "the host was started without --allow-plugins"],
      ["readOnly", "a --read-only host never loads plugins"],
      ["somethingNew", "a later reason"],
    ]) {
      const notice = pluginNotice(remote(closed(gate, reason)))
      assert.ok(notice!.text.includes(reason), notice!.text)
      assert.match(notice!.text, /operator/)
      assert.equal(notice!.canReview, false)
    }
  })

  test("nothing when it loads them all, lists none, or reports nothing", () => {
    assert.equal(pluginNotice(remote(report())), null)
    assert.equal(pluginNotice(remote(report({ plugins: [] }))), null)
    assert.equal(pluginNotice(remote(null)), null)
  })
})

describe("the store reads the host's report", () => {
  function connected(capabilities: string[]) {
    const api = new FakeApi()
    let reads = 0
    api.info = serverInfo({ capabilities })
    api.engine.getPlugins = async () => {
      reads++
      return closed("notAllowed", "r")
    }
    const store = new EditorStore(api, { timers: new FakeTimers(), now: () => 0 })
    api.pushConnection(true)
    return { api, store, reads: () => reads }
  }

  test("once per connection from a host with the capability, and forgotten when it closes", async () => {
    const t = connected(["plugins"])
    await settle()
    assert.equal(t.reads(), 1)
    assert.equal(t.store.hostPlugins.value?.gate, "notAllowed")
    assert.equal(t.store.pluginsSupported.value, true)
    t.api.pushConnection(false)
    assert.equal(t.store.hostPlugins.value, null)
    assert.equal(t.store.pluginsSupported.value, false)
  })

  test("an older host is never asked", async () => {
    const t = connected([])
    await settle()
    assert.equal(t.reads(), 0)
    assert.equal(t.store.hostPlugins.value, null)
  })

  test("the pluginTrust signal is the host state's, and a review asks the main process", async () => {
    const t = connected([])
    assert.equal(t.store.pluginTrust.value, null)
    t.api.pushHost({ pluginTrust: trust() })
    assert.deepEqual(t.store.pluginTrust.value, trust())
    await t.store.reviewPluginTrust()
    assert.ok(t.api.calls.includes("reviewPluginTrust"))
  })
})

describe("names and the answer's shape", () => {
  test("a long list of names is cut", () => {
    assert.equal(pluginNames(["a", "b", "c"], 2), "a, b and 1 more")
    assert.equal(pluginNames(["a", "b"], 2), "a, b")
  })

  test("validatePluginsInfo takes the documented shape and refuses another", () => {
    assert.deepEqual(validatePluginsInfo(report()), report())
    assert.doesNotThrow(() => validatePluginsInfo({ ...report(), gate: "later", listError: "x", extra: 1 }))
    for (const bad of [
      null,
      "x",
      { ...report(), allowed: "yes" },
      { ...report(), gate: 1 },
      { ...report(), reason: undefined },
      { ...report(), listError: 2 },
      { ...report(), plugins: {} },
      { ...report(), plugins: [{ name: "a" }] },
      { ...report(), plugins: [{ name: "a", loaded: false, reason: 3 }] },
    ]) {
      assert.throws(() => validatePluginsInfo(bad), /plugins answer/, JSON.stringify(bad))
    }
  })
})
