import type { ProjectID } from "@/project/schema"
import type { WorkspaceAdapter, WorkspaceAdapterEntry } from "../types"
import { WorktreeAdapter } from "./worktree"

const BUILTIN: Record<string, WorkspaceAdapter> = {
  worktree: WorktreeAdapter,
}

// testagent_change start - 同一项目的多个目录可以为同名适配器分别注册和卸载。
type Entry = { adapter: WorkspaceAdapter }
const state = new Map<ProjectID, Map<string, Entry[]>>()
// testagent_change end

export function getAdapter(projectID: ProjectID, type: string): WorkspaceAdapter {
  const custom = state.get(projectID)?.get(type)?.at(-1)?.adapter // testagent_change
  if (custom) return custom

  const builtin = BUILTIN[type]
  if (builtin) return builtin

  throw new Error(`Unknown workspace adapter: ${type}`)
}

export function listAdapters(projectID: ProjectID): WorkspaceAdapterEntry[] {
  return registeredAdapters(projectID).map(([type, adapter]) => ({
    type,
    name: adapter.name,
    description: adapter.description,
  }))
}

export function registeredAdapters(projectID: ProjectID): [string, WorkspaceAdapter][] {
  const adapters = new Map(Object.entries(BUILTIN))
  // testagent_change start
  for (const [type, entries] of state.get(projectID)?.entries() ?? []) {
    const last = entries.at(-1)
    if (last) adapters.set(type, last.adapter)
  }
  // testagent_change end
  return [...adapters.entries()]
}

// Plugins can be loaded per-project so we need to scope them. If you
// want to install a global one pass `ProjectID.global`
export function registerAdapter(projectID: ProjectID, type: string, adapter: WorkspaceAdapter) {
  // testagent_change start
  const adapters = state.get(projectID) ?? new Map<string, Entry[]>()
  const entries = adapters.get(type) ?? []
  const entry = { adapter }
  entries.push(entry)
  adapters.set(type, entries)
  state.set(projectID, adapters)
  return () => {
    const index = entries.indexOf(entry)
    if (index < 0) return
    entries.splice(index, 1)
    if (!entries.length) adapters.delete(type)
    if (!adapters.size) state.delete(projectID)
  }
  // testagent_change end
}
