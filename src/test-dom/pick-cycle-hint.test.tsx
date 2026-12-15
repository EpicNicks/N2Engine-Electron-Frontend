/// <reference path="../renderer/globals.d.ts" />
// The viewport's "n of m under the pointer" line (issue #552): shown while the object a cycling click selected is still
// the selection, so the user can find out that clicking the same spot again selects the next one.
import "./setup"
import { describe, test, afterEach } from "node:test"
import * as assert from "node:assert/strict"
import { cleanup, render, screen } from "@testing-library/preact"
import { PickCycleHint } from "../renderer/viewport-panel"

describe("PickCycleHint", () => {
  afterEach(cleanup)

  test("says which of the objects under the pointer is selected", () => {
    render(<PickCycleHint cycle={{ entityId: "b", position: 2, count: 4 }} selectedId="b" />)
    assert.equal(screen.getByRole("status").textContent, "2 of 4 under the pointer · click again to select the next")
  })

  test("shows nothing without a cycle, or once something else is selected", () => {
    render(<PickCycleHint cycle={null} selectedId="b" />)
    assert.equal(screen.queryByRole("status"), null)
    cleanup()
    render(<PickCycleHint cycle={{ entityId: "b", position: 2, count: 4 }} selectedId="c" />)
    assert.equal(screen.queryByRole("status"), null)
  })
})
