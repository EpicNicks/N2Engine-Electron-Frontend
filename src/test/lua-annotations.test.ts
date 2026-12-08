import { test } from "node:test"
import assert from "node:assert/strict"
import { annotationSpans } from "../renderer/lua/lua-annotations"

const parts = (line: string) => annotationSpans(line).map(span => `${span.part}:${line.slice(span.from, span.to)}`)

test("a field comment is split into tag, name, type and range", () => {
  assert.deepEqual(parts("  ---@field speed number [0..20.5] Metres per second"),
    ["tag:---@field", "name:speed", "type:number", "range:[0..20.5]"])
  assert.deepEqual(parts(`---@field public mode "walk" | 'run'|nil How it moves`),
    ["tag:---@field", "name:mode", `type:"walk" | 'run'|nil`])
  assert.deepEqual(parts("---@field lives? integer|nil [-1..3]"),
    ["tag:---@field", "name:lives", "type:integer|nil", "range:[-1..3]"])
})

test("what the host does not read is left a plain comment", () => {
  assert.deepEqual(parts("-- @field speed number"), [])
  assert.deepEqual(parts("---@field list number[]"), [])
  assert.deepEqual(parts("---@field speed"), [])
  assert.deepEqual(parts("local a = 1 ---@field a number"), [])
  // A range written backwards, or not of numbers, is tooltip text
  assert.deepEqual(parts("---@field odd number [3..1]"), ["tag:---@field", "name:odd", "type:number"])
  assert.deepEqual(parts("---@field odd number [0x1..0x2]"), ["tag:---@field", "name:odd", "type:number"])
})
