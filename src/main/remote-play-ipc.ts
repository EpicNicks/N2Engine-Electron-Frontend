// Remote Play's IPC (Channels.remotePlay*): the page starts and stops it, sends input and asks for a keyframe. The
// settings are the offered choices only, and the input events are checked as the local game's are.
import type { IpcMain } from "electron"
import { checkInputEvents } from "../protocol/input-events"
import { checkRemotePlaySettings } from "../protocol/remote-play"
import { Channels, type RemotePlayAvailability, type RemotePlayState } from "../shared/api"
import { EditorPage, handleResult } from "./ipc"
import type { RemotePlaySession } from "./remote-play"

export function registerRemotePlayIpc(
  ipcMain: IpcMain,
  deps: { page: EditorPage; session: RemotePlaySession; availability: () => RemotePlayAvailability }
): void {
  const { page, session, availability } = deps
  const handle = (channel: string, handler: (...args: unknown[]) => unknown): void =>
    handleResult(ipcMain, channel, page, handler)

  handle(Channels.remotePlayGet, (): RemotePlayState => session.state)
  handle(Channels.remotePlayAvailability, (): RemotePlayAvailability => availability())
  handle(Channels.remotePlayStart, (settings) => session.start(checkRemotePlaySettings(settings)))
  handle(Channels.remotePlayStop, () => session.stop())
  handle(Channels.remotePlayInput, (events) => session.input(checkInputEvents(events, "events")))
  handle(Channels.remotePlayKeyframe, () => session.requestKeyframe())
}
