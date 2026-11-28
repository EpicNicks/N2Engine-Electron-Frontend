import { test, describe } from "node:test"
import * as assert from "node:assert/strict"
import type { Session, WebContents } from "electron"
import type { EditorPage } from "../main/ipc"
import { PermissionAsk, allowsPermission, registerPermissionHandlers } from "../main/permissions"

const editor = { id: 1 } as unknown as WebContents
const other = { id: 2 } as unknown as WebContents
const url = "file:///C:/Editor%20app/src/index.html"
const page: EditorPage = { getEditor: () => editor, url }

const ask = (change: Partial<PermissionAsk> = {}): PermissionAsk => ({
  contents: editor,
  permission: "pointerLock",
  isMainFrame: true,
  requestingUrl: url,
  ...change,
})

describe("allowsPermission", () => {
  test("pointer lock for the editor's own page, with or without a query or fragment", () => {
    assert.equal(allowsPermission(ask(), page), true)
    assert.equal(allowsPermission(ask({ requestingUrl: `${url}#viewport` }), page), true)
    assert.equal(allowsPermission(ask({ requestingUrl: `${url}?x=1` }), page), true)
  })

  test("no other permission, the editor's page included", () => {
    for (const permission of [
      "keyboardLock", "fullscreen", "media", "geolocation", "notifications", "clipboard-read", "clipboard-sanitized-write",
      "midi", "midiSysex", "openExternal", "display-capture", "hid", "serial", "usb", "fileSystem", "window-management",
      "idle-detection", "unknown", "", "PointerLock",
    ]) {
      assert.equal(allowsPermission(ask({ permission }), page), false, permission)
    }
  })

  test("no other window, frame or page", () => {
    assert.equal(allowsPermission(ask({ contents: other }), page), false)
    assert.equal(allowsPermission(ask({ contents: null }), page), false)
    assert.equal(allowsPermission(ask({ isMainFrame: false }), page), false)
    assert.equal(allowsPermission(ask({ isMainFrame: undefined }), page), false)
    assert.equal(allowsPermission(ask({ requestingUrl: undefined }), page), false)
    assert.equal(allowsPermission(ask({ requestingUrl: "file:///C:/other/index.html" }), page), false)
    assert.equal(allowsPermission(ask({ requestingUrl: "https://example.com/" }), page), false)
    assert.equal(allowsPermission(ask({ requestingUrl: `${url}.evil.html` }), page), false)
  })

  test("nothing when there is no editor window", () => {
    const closed: EditorPage = { getEditor: () => null, url }
    assert.equal(allowsPermission(ask(), closed), false)
    assert.equal(allowsPermission(ask({ contents: null }), closed), false)
  })
})

test("registerPermissionHandlers answers requests and checks by the same rule", () => {
  type Details = { isMainFrame: boolean; requestingUrl?: string }
  let request!: (contents: WebContents, permission: string, callback: (granted: boolean) => void, details: Details) => void
  let check!: (contents: WebContents | null, permission: string, origin: string, details: Details) => boolean
  registerPermissionHandlers(
    {
      setPermissionRequestHandler: (handler: unknown) => void (request = handler as typeof request),
      setPermissionCheckHandler: (handler: unknown) => void (check = handler as typeof check),
    } as unknown as Session,
    page
  )
  const details: Details = { isMainFrame: true, requestingUrl: url }
  const answers: boolean[] = []
  const answer = (granted: boolean): void => void answers.push(granted)
  request(editor, "pointerLock", answer, details)
  request(editor, "media", answer, details)
  request(other, "pointerLock", answer, details)
  assert.deepEqual(answers, [true, false, false])
  assert.equal(check(editor, "pointerLock", "file:///", details), true)
  assert.equal(check(editor, "notifications", "file:///", details), false)
  assert.equal(check(null, "pointerLock", "file:///", details), false)
})
