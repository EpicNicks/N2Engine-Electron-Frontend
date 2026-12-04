// Downloading the archive of a build the remote host made (frontend issue #102, protocol 1.40.0). The host names the
// archive's file name and size; where it goes is the person's choice, in a native save dialog of the main process (the page
// cannot answer it, and neither can the host or an agent). The bytes are written beside the chosen file as "<file>.part" and
// renamed over it when the whole archive arrived, so a failed or cancelled download leaves nothing half-written under the
// chosen name.
import * as fs from "fs"
import * as path from "path"
import type { BuildDownload } from "../shared/api"
import type { ArtifactSink, RemoteBuildRunner } from "./remote-build"

/** The person closed the save dialog: nothing was downloaded, and that is not an error */
export class DownloadCancelled extends Error {
  constructor() {
    super("The download was cancelled")
    this.name = "DownloadCancelled"
  }
}

/** The part of the file system a download uses (a test gives fakes) */
export interface DownloadFiles {
  /** Opens a file for writing, replacing what is there */
  open(file: string): Promise<{ write(chunk: Uint8Array): Promise<void>; close(): Promise<void> }>
  rename(from: string, to: string): Promise<void>
  /** Removes a file; never rejects */
  remove(file: string): Promise<void>
}

export const RealDownloadFiles: DownloadFiles = {
  async open(file) {
    const handle = await fs.promises.open(file, "w")
    return {
      write: async (chunk) => {
        await handle.write(chunk)
      },
      close: () => handle.close(),
    }
  },
  rename: (from, to) => fs.promises.rename(from, to),
  remove: (file) => fs.promises.rm(file, { force: true }).catch(() => undefined),
}

export interface DownloadDeps {
  runner: Pick<RemoteBuildRunner, "download" | "state" | "warn">
  /** The native save dialog, with the host's file name as the suggestion; null when it was closed */
  chooseFile(defaultName: string): Promise<string | null>
  /** Shows the saved file in its folder */
  reveal?(file: string): void
  files?: DownloadFiles
}

/** A file name the dialog may suggest: the host's name without any folder, control characters or a leading dot */
export function suggestedName(name: string): string {
  const base = path.basename(name.replace(/\\/g, "/")).replace(/[\u0000-\u001f\u007f]/g, "").replace(/^\.+/, "")
  return base === "" ? "build-archive" : base.slice(0, 120)
}

/** Writes the chunks to "<file>.part" and renames it over the file when finished */
class FileSink implements ArtifactSink {
  private target: { write(chunk: Uint8Array): Promise<void>; close(): Promise<void> } | null = null
  saved: string | null = null

  constructor(
    private readonly deps: DownloadDeps,
    private readonly files: DownloadFiles
  ) {}

  async begin(name: string): Promise<void> {
    const file = await this.deps.chooseFile(suggestedName(name))
    if (file === null) throw new DownloadCancelled()
    this.saved = file
    this.target = await this.files.open(`${file}.part`)
  }

  async write(chunk: Uint8Array): Promise<void> {
    await this.target?.write(chunk)
  }

  async finish(): Promise<void> {
    await this.target?.close()
    this.target = null
    if (this.saved !== null) await this.files.rename(`${this.saved}.part`, this.saved)
  }

  async abort(): Promise<void> {
    await this.target?.close().catch(() => undefined)
    this.target = null
    if (this.saved !== null) await this.files.remove(`${this.saved}.part`)
  }
}

/**
 * Downloads the last build's archive to a file the person picks. Resolves with the saved path, or with saved null when the
 * dialog was closed. Progress goes to the build's log, about every tenth of the way.
 */
export async function downloadBuildArchive(deps: DownloadDeps): Promise<BuildDownload> {
  const sink = new FileSink(deps, deps.files ?? RealDownloadFiles)
  const id = deps.runner.state.id
  let lastTenth = -1
  try {
    const { name, size } = await deps.runner.download(sink, (done, total) => {
      const tenth = total > 0 ? Math.floor((done * 10) / total) : 10
      if (tenth !== lastTenth && tenth < 10) {
        lastTenth = tenth
        deps.runner.warn(id, `Downloading ${suggestedName(sink.saved ?? "")}: ${tenth * 10}%`)
      }
    })
    deps.runner.warn(id, `Saved ${size} bytes of ${name}`)
    if (sink.saved !== null) deps.reveal?.(sink.saved)
    return { saved: sink.saved, bytes: size }
  } catch (e) {
    // A sink that never began has nothing to remove; one that failed removed its ".part" in abort()
    if (e instanceof DownloadCancelled) return { saved: null, bytes: 0 }
    throw e
  }
}
