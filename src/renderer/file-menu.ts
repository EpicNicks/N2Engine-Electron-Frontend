// The application menu's File > Close Project (main/app-menu.ts): enabled while the toolbar's button would be, and it
// does what that button does, asking about unsaved changes first.
import { effect } from "@preact/signals-core"
import type { FileMenuApi } from "../shared/api"
import type { EditorStore } from "./store"

export function followFileMenu(
  menu: FileMenuApi,
  store: Pick<EditorStore, "view" | "busy" | "closeProject">,
  modalOpen: () => boolean
): void {
  const canClose = () => store.view.value === "editor" && store.busy.value === null
  effect(() => {
    menu.setCanCloseProject(canClose()).catch((e) => console.error("Failed to update the File menu:", e))
  })
  // A dialog that is open (the unsaved changes question, too) is answered first
  menu.onCloseProject(() => {
    if (canClose() && !modalOpen()) void store.closeProject()
  })
}
