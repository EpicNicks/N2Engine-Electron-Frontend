// The read-only list of a missing plugin's component (src/renderer/missing-plugin.ts).
import { test, describe } from "node:test"
import * as assert from "node:assert/strict"
import { MaxSavedText, MaxSavedValues, pluginComponentOf, savedValueText, savedValues } from "../renderer/missing-plugin"

describe("a missing plugin's component", () => {
  test("is told by its type name, <plugin>.<component>", () => {
    assert.deepEqual(pluginComponentOf("n2sample.Spinner"), { plugin: "n2sample", component: "Spinner" })
    assert.deepEqual(pluginComponentOf("my-plugin.Two_2"), { plugin: "my-plugin", component: "Two_2" })
    for (const other of ["CubeRenderer", "LuaComponent", "a.b.c", ".Spinner", "n2sample.", "n2sample.2nd", "a b.C", `${"p".repeat(65)}.C`]) {
      assert.equal(pluginComponentOf(other), null, other)
    }
  })

  test("shows each saved value on one line", () => {
    assert.equal(savedValueText("hello"), "hello")
    assert.equal(savedValueText("two\nlines"), "two?lines")
    assert.equal(savedValueText(2.5), "2.5")
    assert.equal(savedValueText(false), "false")
    assert.equal(savedValueText(null), "null")
    assert.equal(savedValueText({ x: 1, y: 2 }), "x: 1, y: 2")
    assert.equal(savedValueText({ name: "a" }), '{"name":"a"}')
    assert.equal(savedValueText({}), "{}")
    assert.equal(savedValueText([1, 2]), "[1,2]")
    assert.equal(savedValueText("a".repeat(MaxSavedText + 1)), "a".repeat(MaxSavedText) + "...")
  })

  test("lists the component's own values in the data's order, and counts what it leaves off", () => {
    assert.deepEqual(savedValues({ uuid: "u", isActive: true, speed: 90, angle: 1 }), {
      rows: [
        { name: "speed", text: "90" },
        { name: "angle", text: "1" },
      ],
      omitted: 0,
    })
    const many = Object.fromEntries(Array.from({ length: MaxSavedValues + 3 }, (_, i) => [`f${i}`, i]))
    const listed = savedValues(many)
    assert.equal(listed.rows.length, MaxSavedValues)
    assert.equal(listed.omitted, 3)
  })
})
