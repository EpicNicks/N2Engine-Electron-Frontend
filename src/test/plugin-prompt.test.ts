// The native plugin dialog's options and the reading of its answer (review finding on #96): the safe answers are
// pinned here, so a change that swapped the buttons or made Escape, closing or Enter allow would fail. Electron's
// showMessageBox answers Escape and closing with cancelId, and Enter with defaultId.
import { test, describe } from "node:test"
import * as assert from "node:assert/strict"
import {
  AllowButton,
  DontAllowButton,
  PluginButtons,
  PluginReviewButtons,
  pluginAnswerOf,
  pluginDialogOptions,
} from "../main/plugin-prompt"
import type { PluginQuestion } from "../main/plugin-trust"

const question = (over: Partial<PluginQuestion> = {}): PluginQuestion => ({
  projectDir: "/games/p",
  plugins: ["fast"],
  review: false,
  current: null,
  previous: null,
  ...over,
})

describe("the plugin dialog", () => {
  test("the first question: Escape, closing and Enter answer Don't allow", () => {
    const options = pluginDialogOptions(question())
    assert.deepEqual(options.buttons, [...PluginButtons])
    assert.equal(options.buttons[AllowButton], "Allow plugins")
    assert.equal(options.buttons[DontAllowButton], "Don't allow")
    assert.equal(options.buttons[options.cancelId], "Don't allow")
    assert.equal(options.buttons[options.defaultId], "Don't allow")
    // Escape and closing give cancelId, Enter defaultId: each is Don't allow, an answer that is remembered
    assert.equal(pluginAnswerOf(options.cancelId, false), false)
    assert.equal(pluginAnswerOf(options.defaultId, false), false)
    assert.equal(pluginAnswerOf(AllowButton, false), true)
    // Anything else on the first question is Don't allow too, never Allow
    assert.equal(pluginAnswerOf(-1, false), false)
    assert.equal(pluginAnswerOf(7, false), false)
  })

  test("a review: Escape, closing and Enter answer Cancel, which changes nothing", () => {
    for (const current of ["allowed", "declined", null] as const) {
      const options = pluginDialogOptions(question({ review: true, current }))
      assert.deepEqual(options.buttons, [...PluginReviewButtons])
      assert.equal(options.buttons[options.cancelId], "Cancel")
      assert.equal(options.buttons[options.defaultId], "Cancel")
      assert.equal(pluginAnswerOf(options.cancelId, true), null)
      assert.equal(pluginAnswerOf(options.defaultId, true), null)
      assert.equal(pluginAnswerOf(AllowButton, true), true)
      assert.equal(pluginAnswerOf(DontAllowButton, true), false)
      assert.equal(pluginAnswerOf(-1, true), null)
    }
  })

  test("only the Allow button allows, in both sets", () => {
    for (const review of [false, true]) {
      const options = pluginDialogOptions(question({ review }))
      const allowing = options.buttons.map((_, i) => i).filter((i) => pluginAnswerOf(i, review) === true)
      assert.deepEqual(allowing.map((i) => options.buttons[i]), ["Allow plugins"])
      assert.notEqual(options.defaultId, AllowButton)
      assert.notEqual(options.cancelId, AllowButton)
    }
  })

  test("the words are the question's, in a warning with no command links", () => {
    const options = pluginDialogOptions(question({ plugins: ["fast", "paths"] }))
    assert.equal(options.type, "warning")
    assert.equal(options.noLink, true)
    assert.equal(options.title, "Native plugins")
    assert.match(options.message, /2 native plugins/)
    assert.match(options.detail, /\/games\/p/)
  })
})
