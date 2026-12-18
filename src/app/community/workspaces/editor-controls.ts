import type { WorkspaceDocument } from "@shared/schemas/workspace"

export type CommitComponents = (components: WorkspaceDocument["components"]) => void

type State = {
    using: boolean
    draft: WorkspaceDocument | null
    saved: boolean
    dirty: boolean
    busy: boolean
    editingLocked: boolean
    editBlocked: boolean
}

// A manual edit invalidates the assistant's context only when the document actually changed.
// Executing a saved action and editing a draft have different availability rules.
export function editorControls(
    state: State,
    applyEdit: (document: WorkspaceDocument) => boolean,
    onChanged: () => void,
) {
    const { draft, saved, dirty, busy, editingLocked, editBlocked } = state
    const idle = !busy && !editingLocked
    const editable = idle && !editBlocked && !state.using
    const canRun = idle && saved && !dirty
    const pending = saved && dirty
    function apply(document: WorkspaceDocument) {
        if (editable && draft && applyEdit(document)) onChanged()
    }
    const commitComponents: CommitComponents | undefined = editable && draft
        ? components => apply({ ...draft, components }) : undefined
    return {
        apply, commitComponents,
        commitBlock: draft && commitComponents
            ? (block: Extract<WorkspaceDocument["components"][number], { type: "table" | "chart" }>) =>
                commitComponents(draft.components.map(item => item.id === block.id ? block : item))
            : undefined,
        apiEditorDisabled: !commitComponents || pending,
        scriptsLocked: !editable || pending,
        apiActionsEnabled: canRun,
        tableExportsEnabled: canRun,
        actionsEnabled: canRun,
    }
}
