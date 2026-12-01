// The native plugin dialog's options and the reading of its answer, without Electron (plugin-prompt.ts shows it), so
// they are unit tested: "Don't allow" is the default; for the first question it is also what Escape and closing do (an
// answer, remembered), while a review has a Cancel that changes nothing.
import { PluginQuestion, pluginPromptText } from "./plugin-trust"

/** The first question's buttons: the safe answer is the default (index 1) and the cancel answer */
export const PluginButtons = ["Allow plugins", "Don't allow"] as const

/** A review's buttons: Cancel (index 2) is what Escape and closing do */
export const PluginReviewButtons = ["Allow plugins", "Don't allow", "Cancel"] as const

/** The index of Allow in both sets: the only response that allows */
export const AllowButton = 0
/** The index of Don't allow in both sets */
export const DontAllowButton = 1

/** What dialog.showMessageBox is given */
export interface PluginDialogOptions {
  type: "warning"
  buttons: string[]
  /** What Enter answers */
  defaultId: number
  /** What Escape and closing the dialog answer */
  cancelId: number
  noLink: true
  title: string
  message: string
  detail: string
}

/**
 * The dialog for a question. Default and cancel are never Allow: on the first question they are Don't allow (Escape and
 * closing answer it), on a review Cancel.
 */
export function pluginDialogOptions(question: PluginQuestion): PluginDialogOptions {
  const { message, detail } = pluginPromptText(question)
  const safe = question.review ? PluginReviewButtons.indexOf("Cancel") : DontAllowButton
  return {
    type: "warning",
    buttons: [...(question.review ? PluginReviewButtons : PluginButtons)],
    defaultId: safe,
    cancelId: safe,
    noLink: true,
    title: "Native plugins",
    message,
    detail,
  }
}

/**
 * The answer a response gives: true only for Allow; false for Don't allow, and on the first question for any other
 * response too (closing it is Don't allow); null on a review for anything but its two answers (Cancel changes nothing).
 */
export function pluginAnswerOf(response: number, review: boolean): boolean | null {
  if (response === AllowButton) return true
  if (response === DontAllowButton) return false
  return review ? null : false
}
