// The web permissions of the editor's session. One is granted: pointer lock, to the editor's own page, for capturing the
// mouse in a running game (renderer/play-capture.ts). Every other request and check (camera, microphone, notifications,
// clipboard, ...) is refused: copy and paste use Electron's clipboard through the main process (clipboard-ipc.ts), which
// needs none.
import type { Session, WebContents } from "electron"
import type { EditorPage } from "./ipc"

/** What a permission request or check says of who asks */
export interface PermissionAsk {
  contents: WebContents | null
  permission: string
  isMainFrame?: boolean
  requestingUrl?: string
}

/** Pointer lock for the editor window's main frame showing the editor's own index.html, and nothing else */
export function allowsPermission(ask: PermissionAsk, page: EditorPage): boolean {
  if (ask.permission !== "pointerLock") return false
  const editor = page.getEditor()
  if (!editor || ask.contents !== editor || ask.isMainFrame !== true) return false
  return ask.requestingUrl?.split(/[?#]/)[0] === page.url
}

export function registerPermissionHandlers(
  session: Pick<Session, "setPermissionRequestHandler" | "setPermissionCheckHandler">,
  page: EditorPage
): void {
  session.setPermissionRequestHandler((contents, permission, callback, details) =>
    callback(
      allowsPermission(
        { contents, permission, isMainFrame: details.isMainFrame, requestingUrl: details.requestingUrl },
        page
      )
    )
  )
  session.setPermissionCheckHandler((contents, permission, _origin, details) =>
    allowsPermission(
      { contents, permission, isMainFrame: details.isMainFrame, requestingUrl: details.requestingUrl },
      page
    )
  )
}
