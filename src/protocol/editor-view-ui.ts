// The game's screen-space UI in the editor view (protocol 1.46.0: SetEditorViewOptions' ui, uiWidth and uiHeight). The host
// draws the overlay canvases flat in the world, laid out for a screen of uiWidth x uiHeight, one pixel to one world unit,
// the screen's bottom-left corner at the world origin. 0 x 0 is the viewport's own size.

/** The protocol minor that added ui, uiWidth and uiHeight to SetEditorViewOptions */
export const EditorViewUIMinMinor = 46

/** The largest uiWidth or uiHeight a host takes */
export const MaxUISize = 16384

/** Whether a host speaking this protocol version takes the UI view options (never throws) */
export function hostHasEditorViewUI(protocolVersion: unknown): boolean {
  const match = typeof protocolVersion === "string" ? /^(\d+)\.(\d+)\.(\d+)$/.exec(protocolVersion) : null
  if (!match) return false
  const major = Number(match[1])
  return major > 1 || (major === 1 && Number(match[2]) >= EditorViewUIMinMinor)
}

/** A screen the UI is laid out for: width and height in pixels, or 0 x 0 for the viewport's size */
export interface UIScreenSize { width: number; height: number }

/** The sizes the View menu offers; the first is the default */
export const UIScreenSizes: ReadonlyArray<UIScreenSize & { label: string }> = [
  { width: 1920, height: 1080, label: "1920 x 1080" },
  { width: 1280, height: 720, label: "1280 x 720" },
  { width: 2560, height: 1440, label: "2560 x 1440" },
  { width: 1080, height: 1920, label: "1080 x 1920 (portrait)" },
  { width: 0, height: 0, label: "Viewport size" },
]

export const DefaultUIScreenSize: UIScreenSize = { width: UIScreenSizes[0].width, height: UIScreenSizes[0].height }

/** Whether a size is one a host takes: both 0, or both whole numbers from 1 to MaxUISize */
export function isUIScreenSize(width: unknown, height: unknown): boolean {
  const side = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= MaxUISize
  return side(width) && side(height) && (width === 0) === (height === 0)
}
