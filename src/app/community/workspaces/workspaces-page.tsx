import { useLocation } from "react-router"
import { DraftLogContext } from "./draft-log"
import { createClientId } from "@/lib/client-id"
import { useEffect, useLayoutEffect, useState, type ComponentProps } from "react"
import { useQueryClient } from "@tanstack/react-query"
import { onWorkspaceResultsReset } from "../queries"
import { Button } from "@/components/ui/button"
import { useReportDirty } from "../use-report-dirty"
import { MobileNavigation } from "../layout/community-sidebar"
import { workspaceSourceIds } from "@shared/workspace-sources"
import type { WorkspaceInputs } from "./workspace-inputs"
import type { LiveWorkspaceSelection } from "../navigation"
import type { StoredWorkspace } from "@shared/schemas/workspace-response"
import type { WorkspaceDocument } from "@shared/schemas/workspace"
import type { AssistantTurn } from "@shared/schemas/assistant-turn"
import { CreateWorkspace } from "./create-workspace"
import { WorkspaceCatalog } from "./workspace-catalog"
import type { CreationAnswer } from "./creation-history"

type EditorModule = typeof import("./workspace-editor")

function LoadingEditor({ unsaved, report, retry }: {
    unsaved: boolean; report: (dirty: boolean) => void; retry?: () => void
}) {
    useReportDirty(unsaved, report)
    return <div className="flex flex-wrap items-center gap-2 p-6">
        <MobileNavigation />
        {retry ? <>
            <p role="alert">编辑器加载失败。{unsaved && "草稿已保留，请勿刷新页面。"}</p>
            <Button size="sm" variant="outline" onClick={retry}>重新加载编辑器</Button>
        </> : <p role="status">正在加载工作台编辑器…</p>}
    </div>
}

function WorkspaceEditor(props: ComponentProps<EditorModule["default"]>) {
    const [module, setModule] = useState<EditorModule>()
    const [failed, setFailed] = useState(false)
    useEffect(() => {
        if (failed) return
        let active = true
        import("./workspace-editor").then(
            editor => { if (active) setModule(editor) },
            () => { if (active) setFailed(true) },
        )
        return () => { active = false }
    }, [failed])
    if (!module) return <LoadingEditor unsaved={!props.saved} report={props.onDirtyChange}
        retry={failed ? () => setFailed(false) : undefined} />
    return <module.default {...props} />
}

type AiModelSelection = AssistantTurn["aiModel"]

export function LiveWorkspacesPage({
    selected,
    inputs,
    onPendingChange,
    onSelect,
    onSaved,
    onDirtyChange,
}: {
    selected: LiveWorkspaceSelection
    onSelect: (selection: string | null) => void
    onSaved: (workspace: StoredWorkspace) => void
    inputs: WorkspaceInputs
    onPendingChange: (pending: boolean) => void
    onDirtyChange: (dirty: boolean) => void
}) {
    const [generated, setGenerated] = useState<{ document: WorkspaceDocument; sourceIds: string[]; aiModel?: AiModelSelection; answer?: CreationAnswer } | null>(
        null,
    )
    const client = useQueryClient()
    function forgetHistory() {
        setGenerated(current => current?.answer?.history.length
            ? { ...current, answer: { reply: current.answer.reply, history: [] } }
            : current)
    }
    useLayoutEffect(() => {
        if (!generated?.answer?.history.length) return
        return onWorkspaceResultsReset((owner, id) => {
            if (owner === client && generated.sourceIds.includes(id)) forgetHistory()
        })
    }, [client, generated])
    const location = useLocation()
    const [draftId, setDraftId] = useState(() => inputs.readCreation(location.state?.request).draftId ?? createClientId())
    function restart() { setDraftId(createClientId()) }
    if (!selected) return <WorkspaceCatalog onCreate={() => onSelect("new")} onOpen={onSelect} onPendingChange={onPendingChange} />
    if (selected === "new" && !generated)
        return (
            <DraftLogContext value={{ id: draftId, restart }}>
                <CreateWorkspace
                    inputs={inputs}
                    onPendingChange={onPendingChange}
                    onCreated={({ document }, answer, sourceIds, aiModel) => setGenerated({ document, sourceIds, aiModel, answer })}
                    onManualCreated={document => { restart(); setGenerated({ document, sourceIds: workspaceSourceIds(document) }) }}
                    onDirtyChange={onDirtyChange}
                />
            </DraftLogContext>
        )
    return (
        <DraftLogContext value={{ id: selected === "new" ? draftId : undefined }}>
            <WorkspaceEditor
                inputs={inputs}
                onPendingChange={onPendingChange}
                saved={selected === "new" ? null : selected}
                initialDocument={generated?.document}
                initialAnswer={generated?.answer}
                onForgetHistory={generated?.answer?.history.length ? forgetHistory : undefined}
                initialSourceIds={generated?.sourceIds}
                initialAiModel={generated?.aiModel}
                onSaved={onSaved}
                onBack={() => onSelect(null)}
                onDiscardNew={() => { restart(); setGenerated(null) }}
                onDirtyChange={onDirtyChange}
            />
        </DraftLogContext>
    )
}
