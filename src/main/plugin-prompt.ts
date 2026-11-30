// The question about a project's native plugins, as a native dialog of the main process (plugin-trust.ts decides when to
// ask). It is a main-process dialog, not a page dialog, because its answer gates the host's arguments: neither the page
// nor an AI agent can answer it for the user. "Don't allow" is the default button; for the first question it is also
// what Escape and closing do (an answer, remembered), while a review has a Cancel that changes nothing.
import { BrowserWindow, dialog } from "electron"
import { PluginQuestion, pluginPromptText } from "./plugin-trust"

/** The first question's buttons: the safe answer is the default (index 1) and the cancel answer */
export const PluginButtons = ["Allow plugins", "Don't allow"] as const

/** A review's buttons: Cancel (index 2) is what Escape and closing do */
export const PluginReviewButtons = ["Allow plugins", "Don't allow", "Cancel"] as const

/** Asks about the project's plugins: true for Allow, false for Don't allow, null when a review was cancelled */
export async function askPlugins(window: BrowserWindow | null, question: PluginQuestion): Promise<boolean | null> {
  const { message, detail } = pluginPromptText(question)
  const review = question.current !== null
  const options = {
    type: "warning" as const,
    buttons: [...(review ? PluginReviewButtons : PluginButtons)],
    defaultId: review ? 2 : 1,
    cancelId: review ? 2 : 1,
    noLink: true,
    title: "Native plugins",
    message,
    detail,
  }
  const result = window ? await dialog.showMessageBox(window, options) : await dialog.showMessageBox(options)
  if (result.response === 0) return true
  return result.response === 1 ? false : null
}
