import { test, describe } from "node:test"
import * as assert from "node:assert/strict"
import { computed, signal } from "@preact/signals-core"
import { followFileMenu } from "../renderer/file-menu"
import type { View } from "../renderer/store"

function setup() {
  const open = signal(false)
  const busy = signal<string | null>(null)
  const state = { enabled: [] as boolean[], closes: 0, modal: false, choose: () => {} }
  followFileMenu(
    {
      onCloseProject: (listener) => {
        state.choose = listener
      },
      setCanCloseProject: async (can) => {
        state.enabled.push(can)
      },
    },
    {
      view: computed<View>(() => (open.value ? "editor" : "welcome")),
      busy,
      closeProject: async () => {
        state.closes++
      },
    },
    () => state.modal
  )
  return { open, busy, state }
}

describe("the page's side of File > Close Project", () => {
  test("it is enabled only with a project open and nothing busy", () => {
    const { open, busy, state } = setup()
    open.value = true
    busy.value = "Restarting the editor host..."
    busy.value = null
    open.value = false
    assert.deepEqual(state.enabled, [false, true, false, true, false])
  })

  test("choosing it closes the open project", () => {
    const { open, state } = setup()
    open.value = true
    state.choose()
    assert.equal(state.closes, 1)
  })

  test("it does nothing on the project screen, while busy, or with a dialog open", () => {
    const { open, busy, state } = setup()
    state.choose()
    open.value = true
    busy.value = "Saving..."
    state.choose()
    busy.value = null
    state.modal = true
    state.choose()
    assert.equal(state.closes, 0)
  })
})
