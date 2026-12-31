// The Profiler panel's captures as files: the page has no file system, so it hands the bytes over and gets them back. The
// person picks each file in a native dialog, so no path comes from the page. What the bytes mean is the page's to say
// (src/protocol/profile.ts); a file is only checked for its size and first bytes here.
import type { IpcMain } from "electron"
import * as fs from "node:fs/promises"
import * as path from "node:path"
import { MaxProfileFileBytes } from "../protocol/profile"
import { Channels, type ProfileFile } from "../shared/api"
import { handleResult, type EditorPage } from "./ipc"

const Magic = "N2PROF\r\n"
const Filters = [{ name: "N2Engine profile", extensions: ["n2prof"] }]

export interface ProfileFileDialogs {
  save(options: { title: string; defaultPath: string; filters: typeof Filters }): Promise<string | null>
  open(options: { title: string; defaultPath?: string; filters: typeof Filters; properties: ["openFile"] }): Promise<string | null>
}

const isCapture = (bytes: Uint8Array): boolean => Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(8, bytes.length)).toString("latin1") === Magic

/** A file name of the page's suggestion that is only a name, on every system */
export function profileFileName(suggested: string): string {
  const name = suggested.replace(/\.n2prof$/i, "").replace(/[^\p{L}\p{N}._ -]/gu, "_").replace(/^[. ]+|[. ]+$/g, "").slice(0, 80)
  return `${name || "profile"}.n2prof`
}

export function registerProfileIpc(ipcMain: IpcMain, deps: { page: EditorPage; dialogs: ProfileFileDialogs; projectPath(): string | null }): void {
  /** Where n2build profile puts its captures, when it has made any; else the project's folder */
  const folder = async (): Promise<string | undefined> => {
    const project = deps.projectPath()
    if (project === null) return undefined
    const made = path.join(project, ".n2", "profile")
    return (await fs.stat(made).catch(() => null))?.isDirectory() ? made : project
  }

  /** The name it was saved under, or null when the person cancelled */
  handleResult(ipcMain, Channels.profileSave, deps.page, async (bytes, suggested): Promise<string | null> => {
    if (!(bytes instanceof Uint8Array) || !isCapture(bytes)) throw new Error("That is no profile")
    if (typeof suggested !== "string") throw new Error("save takes a name")
    const file = await deps.dialogs.save({ title: "Save the profile", defaultPath: path.join((await folder()) ?? "", profileFileName(suggested)), filters: Filters })
    if (file === null) return null
    await fs.writeFile(file, bytes)
    return path.basename(file)
  })

  handleResult(ipcMain, Channels.profileOpen, deps.page, async (): Promise<ProfileFile | null> => {
    const defaultPath = await folder()
    const file = await deps.dialogs.open({ title: "Open a profile", ...(defaultPath ? { defaultPath } : {}), filters: Filters, properties: ["openFile"] })
    if (file === null) return null
    const { size } = await fs.stat(file)
    if (size > MaxProfileFileBytes) throw new Error(`The profile is too large for the editor (${Math.round(size / 1048576)} MB): read it with n2build profile report`)
    const bytes = await fs.readFile(file)
    if (!isCapture(bytes)) throw new Error("This is not an N2Engine profiler capture")
    return { name: path.basename(file), bytes: new Uint8Array(bytes) }
  })
}
