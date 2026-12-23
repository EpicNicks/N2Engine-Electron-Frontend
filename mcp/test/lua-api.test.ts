// n2_search_lua_api: the search over the bundled script API, and the tool's answer.
import { test, describe, after } from "node:test"
import * as assert from "node:assert/strict"
import * as limits from "../src/limits"
import { RuntimeApi, searchLuaApi } from "../src/lua-api"
import { closeAllHarnesses, startHarness, textOf } from "./harness"

after(closeAllHarnesses)

const names = (query: string): string[] => searchLuaApi(RuntimeApi, query).map((h) => h.name)

describe("the script API search", () => {
  test("a class named exactly comes first, with its members", () => {
    const [first] = searchLuaApi(RuntimeApi, "gameobject")
    assert.equal(first.kind, "class")
    assert.equal(first.name, "GameObject")
    assert.ok(first.members?.some((m) => m.startsWith("GameObject:FindChild(name: string)")), String(first.members))
  })

  test("a function is found with : or ., with its arguments or without, and by its last part", () => {
    for (const query of ["GameObject:FindChild", "GameObject.FindChild", "gameobject:findchild(name)", "FindChild"]) {
      assert.equal(names(query)[0], "GameObject.FindChild", query)
    }
    assert.equal(searchLuaApi(RuntimeApi, "FindChild")[0].signature, "GameObject:FindChild(name: string): GameObject|nil")
  })

  test("words are searched in names and comments, all of them, names first", () => {
    assert.ok(names("raycast 2d").includes("Physics2D.Raycast"))
    assert.ok(!names("raycast 2d").includes("Physics.Raycast"))
    assert.deepEqual(names("nosuchword"), [])
    assert.deepEqual(names("  "), [])
  })

  test("a query is text, not a pattern", () => {
    assert.deepEqual(names("(.*)"), [])
    assert.deepEqual(names("[a-z]+"), [])
  })
})

describe("n2_search_lua_api", () => {
  test("answers from the bridge without asking the host, and says when there is more", async () => {
    const h = await startHarness()
    const r = await h.call("n2_search_lua_api", { query: "Get", limit: 3 })
    assert.ok(!r.isError, textOf(r))
    assert.equal(r.structuredContent.source, "bridge")
    assert.equal(r.structuredContent.untrusted, false)
    assert.equal(r.structuredContent.truncated, true)
    assert.equal(r.structuredContent.data.hits.length, 3)
    assert.ok(r.structuredContent.data.matches > 3)
    assert.match(r.structuredContent.data.engineRef, /^[0-9a-f]{40}$/)
    const none = await h.call("n2_search_lua_api", { query: "nosuchword" })
    assert.ok(!none.isError)
    assert.deepEqual(none.structuredContent.data.hits, [])
    assert.equal((await h.call("n2_search_lua_api", { query: "x", limit: limits.LuaApiMaxHits + 1 })).isError, true)
    await h.close()
  })
})
