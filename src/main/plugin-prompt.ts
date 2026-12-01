// The question about a project's native plugins, as a native dialog of the main process (plugin-trust.ts decides when to
// ask). It is a main-process dialog, not a page dialog, because its answer gates the host's arguments: neither the page
// nor an AI agent can answer it for the user. The options and the reading of the answer are plugin-dialog.ts's (no
// Electron there, so they are unit tested); only this file touches Electron.
import { BrowserWindow, dialog } from "electron"
import { pluginAnswerOf, pluginDialogOptions } from "./plugin-dialog"
import type { PluginQuestion } from "./plugin-trust"

/** Asks about the project's plugins: true for Allow, false for Don't allow, null when a review was cancelled */
export async function askPlugins(window: BrowserWindow | null, question: PluginQuestion): Promise<boolean | null> {
  const options = pluginDialogOptions(question)
  const result = window ? await dialog.showMessageBox(window, options) : await dialog.showMessageBox(options)
  return pluginAnswerOf(result.response, question.review)
}
