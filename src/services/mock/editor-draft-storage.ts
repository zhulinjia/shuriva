import type { Workspace } from "./types"

const DRAFT_KEY_PREFIX = "shuriva-editor-draft-v1:"

export function readStoredDraft(original: Workspace): Workspace | null {
  try {
    const raw = sessionStorage.getItem(`${DRAFT_KEY_PREFIX}${original.id}`)
    if (!raw) return null
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== "object") return null
    const candidate = parsed as Workspace
    if (
      candidate.id !== original.id ||
      candidate.kind !== original.kind ||
      typeof candidate.title !== "string" ||
      !candidate.bindings ||
      !candidate.config ||
      !Array.isArray(candidate.datasourceIds)
    ) {
      return null
    }
    return candidate
  } catch {
    return null
  }
}

export function storeEditorDraft(id: string, draft: Workspace | null) {
    try {
        const key = DRAFT_KEY_PREFIX + id
        if (draft) sessionStorage.setItem(key, JSON.stringify(draft))
        else sessionStorage.removeItem(key)
    } catch {
        // Editing remains available when session storage is disabled or full.
    }
}

export function clearEditorDrafts() {
    for (let index = sessionStorage.length - 1; index >= 0; index--) {
        const key = sessionStorage.key(index)
        if (key?.startsWith(DRAFT_KEY_PREFIX)) sessionStorage.removeItem(key)
    }
}

export function clearSavedEditorDraft(submitted: Workspace) {
    try {
        const key = DRAFT_KEY_PREFIX + submitted.id
        if (sessionStorage.getItem(key) === JSON.stringify(submitted)) sessionStorage.removeItem(key)
    } catch {
        // A successful save is independent of session storage availability.
    }
}
