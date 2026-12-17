import { contextBridge, ipcRenderer } from "electron"
import type { Call } from "../shared/model.ts"

const call: Call = async (method, ...args) => {
  const reply = await ipcRenderer.invoke("agentrick", method, args)
  if (reply.error) throw new Error(reply.error)
  return reply.result
}

contextBridge.exposeInMainWorld("agentrick", { call })
