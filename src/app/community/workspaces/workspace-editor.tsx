import { WorkspaceMemoryDialog } from "./workspace-memory-dialog"
import { ScriptProvider } from "./runtime/transforms/batch"
import { sessionQuery } from "../auth/session-query"
import { labelSources } from "@shared/datasource-labels"
import { workspaceSourceIds } from "@shared/workspace-sources"
import { ApiActionLauncher } from "./api-actions/launcher"
import { ApiRepairContext } from "./api-actions/review-bindings"
import type { WorkspaceInputs } from "./workspace-inputs"
import { useReportDirty, useReportPending } from "../use-report-dirty"
import { datasourceListQuery } from "../queries"
import { useRef, useState } from "react"
import { useLocation } from "react-router"
import { workspaceEditorKey } from "../navigation"
import { useQuery } from "@tanstack/react-query"
import { ConfirmDialog } from "@/components/common/confirm-dialog"
import { WorkspaceSplitView } from "@/components/layout/workspace-split-view"
import { useWorkspaceAssistant } from "./use-workspace-assistant"
import type { StoredWorkspace } from "@shared/schemas/workspace-response"
import type { WorkspaceDocument } from "@shared/schemas/workspace"
import type { AssistantTurn } from "@shared/schemas/assistant-turn"
import { useWorkspaceDraft } from "./use-workspace-draft"
import { useAiModelSelection } from "../ai/use-ai-model-selection"
import { LiveAiSidebar } from "./ai-sidebar"
import { getCountDisplayView } from "@/components/workspace-blocks/count/count-display-registry"
import { CreateSetupDialog, type SetupAction } from "./create-setup-dialog"
import { WorkspacePreview, SeparatePreview } from "./workspace-preview"
import type { CreationAnswer } from "./creation-history"
import { WorkspaceDraftChanges } from "./workspace-draft-changes"
import { SqlHost, sqlTargets } from "./database/host"
import { EditReviewDialog } from "./edit-review"
import { WorkspaceEditorToolbar } from "./workspace-editor-toolbar"
import { editorControls } from "./editor-controls"

type AiModelSelection = AssistantTurn["aiModel"]

type WorkspaceEditorProps = {
    saved: StoredWorkspace | null
    initialDocument?: WorkspaceDocument
    initialAnswer?: CreationAnswer
    onForgetHistory?: () => void
    initialSourceIds?: string[]
    initialAiModel?: AiModelSelection
    onSaved: (workspace: StoredWorkspace) => void
    onBack: () => void
    onDiscardNew?: () => void
    inputs: WorkspaceInputs
    onPendingChange: (pending: boolean) => void
    onDirtyChange: (dirty: boolean) => void
}

function editingBlockReason(document: WorkspaceDocument | null) {
    const missingDisplay = document?.components.find(
        (component) => component.type === "count" && component.display && !getCountDisplayView(component.display.type),
    )
    return missingDisplay?.type === "count" && missingDisplay.display
        ? `请恢复展示组件 ${missingDisplay.display.type} 后再修改工作台。`
        : undefined
}

function useEditor(props: WorkspaceEditorProps) {
    const { saved, initialDocument, initialSourceIds, initialAiModel } = props
    const { onSaved, onDirtyChange } = props
    const feedback = props.initialAnswer?.reply.feedback
    const [sidebarView, setSidebarView] = useState<"hidden" | "prompt" | "open">(
        saved ? "hidden" : feedback?.taskProgress || feedback?.partial || feedback?.notices.length ? "open" : "prompt",
    )
    const [using, setUsing] = useState(false)
    const sidebarCollapsed = using || sidebarView === "hidden"
    const toggleRef = useRef<HTMLButtonElement>(null)
    const entryKey = workspaceEditorKey(useLocation())
    const [resumed] = useState(() => {
        if (saved) return props.inputs.readEditor(saved.id, entryKey)
        if (props.initialAnswer) return
        return props.inputs.readDraft(entryKey)
    })
    const aiModel = useAiModelSelection(initialAiModel, !sidebarCollapsed, resumed?.choice)
    const sources = useQuery(datasourceListQuery)
    const session = useWorkspaceDraft(saved, initialDocument, onSaved, feedback?.taskReceipt)
    const scripts = useQuery({ ...sessionQuery, enabled: false }).data?.browserTransforms === true
    const { draft, dirty } = session
    const [titleInput, setTitleInput] = useState<string | null>(null)
    const titleChanged = titleInput !== null && titleInput.trim() !== draft?.title
    const [setup, setSetup] = useState<SetupAction | null>(null)
    const [dialogPending, setDialogPending] = useState(false)
    const [dialogDirty, setDialogDirty] = useState(false)
    const [discardOpen, setDiscardOpen] = useState(false)
    const [overwriteOpen, setOverwriteOpen] = useState(false)
    const editBlocked = editingBlockReason(saved?.document ?? draft)
    const entries = labelSources(sources.data ?? [])
    const sourceNames = new Map(entries.map(source => [source.id, source.name]))

    const assistant = useWorkspaceAssistant({
        inputs: props.inputs, entryKey,
        workspaceId: session.savedId,
        revision: session.revision,
        localRevision: session.localRevision,
        dirty,
        initialAnswer: props.initialAnswer,
        draft,
        sourceNames,
        initialSourceIds: resumed?.sourceIds ?? initialSourceIds,
        resumed, choice: aiModel.choice, onForgetHistory: props.onForgetHistory,
        aiModel: aiModel.issue ? undefined : aiModel.current?.value,
        modelScope: aiModel.modelScope,
        modelIssue: aiModel.issue,
        savingOrRefreshing: session.saving || session.refreshing || titleInput !== null,
        editingLocked: session.editingLocked,
        saveError: session.saveError,
        editBlocked,
        onApply: session.applyEdit,
        onExpand: () => setSidebarView("open"),
        onChooseSources: () => setSetup("picker"),
    })
    const { busy } = assistant
    useReportDirty(dirty || dialogDirty || titleChanged, onDirtyChange)
    useReportPending(session.saving || dialogPending, props.onPendingChange)

    // Use the history refresh path only when no local changes would be replaced.
    const readLatest = assistant.revisionConflict && session.savedId
        && !dirty && !dialogDirty && titleInput === null && !session.editingLocked
        ? () => session.readLatest(assistant.historyApplied, true) : undefined
    const controls = editorControls({
        draft, dirty, saved: !!saved, busy, using,
        editBlocked: !!editBlocked, editingLocked: session.editingLocked,
    }, session.applyEdit, assistant.documentEdited)

    return {
        session, controls, entries, sourceNames, assistant, scripts, aiModel, editBlocked, using, setUsing, readLatest,
        sidebarCollapsed, sidebarView, setSidebarView, toggleRef, titleInput, setTitleInput,
        setup, setSetup, setDialogPending, setDialogDirty, discardOpen, setDiscardOpen, overwriteOpen, setOverwriteOpen,
    }
}

type Editor = ReturnType<typeof useEditor>

function EditorCanvas({ editor, saved, onBack, onToggleSidebar }: {
    editor: Editor
    onToggleSidebar: () => void
} & Pick<WorkspaceEditorProps, "saved" | "onBack">) {
    const {
        session, controls, sourceNames, assistant, scripts, entries, editBlocked, sidebarCollapsed,
        toggleRef, titleInput, setTitleInput, setDiscardOpen, setOverwriteOpen,
    } = editor
    const { draft, dirty, requiresOverwrite, saveDraft } = session
    const [repair, setRepair] = useState(false)
    const [pendingTitle, setPendingTitle] = useState<string>()
    const { busy } = assistant
    function applyTitle(title: string) {
        if (!draft || draft.title === title) return
        assistant.documentEdited()
        session.rename(title)
    }
    const discard = () => {
        if (!saved) {
            setDiscardOpen(true)
            return
        }
        session.restore()
        assistant.restore()
    }
    return (
        <div className="@container mx-auto w-full max-w-(--spacing-page) px-4 pb-3 max-[880px]:px-3">
            <WorkspaceEditorToolbar
                session={{ ...session, rename(title) {
                    if (session.renameDropsProgress && draft?.title !== title) setPendingTitle(title)
                    else applyTitle(title)
                } }}
                using={editor.using}
                onToggleMode={() => editor.setUsing(!editor.using)}
                modeLocked={busy || session.saving || session.refreshing || session.editingLocked || !!assistant.proposal.current}
                sourceNames={sourceNames}
                onLayoutChange={controls.commitComponents && controls.apply}
                editTarget={assistant.editTarget}
                titleEdit={{ value: titleInput, setValue: setTitleInput }}
                apiEditor={draft && <ApiActionLauncher sources={entries} document={draft} workspaceId={saved?.id}
                    repair={repair} onClose={() => setRepair(false)} disabled={controls.apiEditorDisabled} apply={controls.apply} />}
                hasSavedVersion={!!saved}
                busy={busy}
                editBlocked={!!editBlocked}
                showAutoSaved={session.autoSaved && !busy && !assistant.turnFailed}
                sidebarCollapsed={sidebarCollapsed}
                toggleRef={toggleRef}
                onToggleSidebar={onToggleSidebar}
                onBack={onBack}
                onDiscard={discard}
                onSave={() => (requiresOverwrite ? setOverwriteOpen(true) : saveDraft())}
                onRestored={assistant.historyApplied}
            />
            {pendingTitle && <ConfirmDialog
                open
                onOpenChange={open => { if (!open) setPendingTitle(undefined) }}
                title="改名后仅保存工作台？"
                description="制作进度只适用于原草稿。现在改名将保存工作台，但不会保存本次制作进度。要保留进度，请先保存原草稿，再修改标题。"
                cancelLabel="保留原草稿"
                confirmLabel="改名并仅保存工作台"
                onConfirm={() => {
                    setPendingTitle(undefined)
                    applyTitle(pendingTitle)
                }}
            />}
            {saved && draft && dirty && !session.saving && (
                <WorkspaceDraftChanges previous={saved.document} draft={draft} sourceNames={sourceNames} />
            )}
            {session.previewDocument ? (
                <ScriptProvider proposal={assistant.proposal.current?.checking ? undefined : assistant.proposal.current?.value}
                    host={editor.using ? null : { enabled: scripts, commit: session.commitScript,
                    candidate: assistant.proposal.current?.checking ? undefined : assistant.proposal.current?.value.candidate,
                    proposalRef: assistant.proposal.current?.value.ref, note: assistant.proposal.current?.note,
                    dismiss: (applied) => assistant.scriptFinished(!!applied),
                    locked: controls.scriptsLocked }}>
                <ApiRepairContext value={draft === session.previewDocument && !editor.using && titleInput === null && !controls.apiEditorDisabled
                    ? () => setRepair(true) : undefined}>
                <WorkspacePreview
                    document={session.previewDocument}
                    displayTitle={draft?.title}
                    saved={session.previewSaved}
                    apiActionsEnabled={controls.apiActionsEnabled}
                    tableExportsEnabled={controls.tableExportsEnabled}
                    receiptWorkspaceId={!busy && session.previewSaved &&
                        session.previewSaved.document.apiActions?.length ? session.previewSaved.id : undefined}
                    fileSources={entries.filter(s => s.engine === "file").map(s => s.id)}
                    actionsEnabled={controls.actionsEnabled}
                    sourceNames={sourceNames}
                    editTarget={editor.using ? undefined : assistant.editTarget}
                    commitBlock={controls.commitBlock}
                />
                </ApiRepairContext>
                </ScriptProvider>
            ) : (
                <p className="py-8 text-label text-muted-foreground">工作台草稿不可用，请返回创建入口。</p>
            )}
        </div>
    )
}

export default function WorkspaceEditor(props: WorkspaceEditorProps) {
    const { saved, onDiscardNew, onBack } = props
    const editor = useEditor(props)
    const {
        assistant, controls, sourceNames, entries, aiModel, sidebarView, sidebarCollapsed, setSidebarView, toggleRef,
        setup, setSetup, setDialogPending, setDialogDirty, discardOpen, setDiscardOpen, overwriteOpen, setOverwriteOpen,
    } = editor
    const { busy } = assistant
    const { draft, saveDraft } = editor.session
    function openAssistant() {
        setSidebarView("open")
        requestAnimationFrame(() => assistant.sidebar.instructionRef.current?.focus())
    }
    function closeAssistant() {
        setSidebarView("hidden")
        toggleRef.current?.focus()
    }
    const sidebar = (
        <LiveAiSidebar
            {...assistant.sidebar}
            memory={saved && <WorkspaceMemoryDialog key={saved.id} saved={saved} disabled={busy || !!assistant.proposal.current}
                onContinue={assistant.continueTask} proposals={assistant.ruleProposals} setProposals={assistant.setRuleProposals} />}
            onReadLatest={editor.readLatest}
            onEditAfterError={editor.readLatest ? undefined : assistant.sidebar.onEditAfterError}
            promptOnly={sidebarView === "prompt" && !assistant.sidebar.error}
            onExpand={openAssistant}
            onCollapse={closeAssistant}
            model={{ ...aiModel, disabled: busy, recovery: assistant.recovery, onOpenSettings: () => setSetup("model") }}
        />
    )

    return (
        <SqlHost value={draft ? {
            ...sqlTargets(entries, workspaceSourceIds(draft)),
            document: draft, workspace: saved ? { id: saved.id, revision: saved.revision } : undefined,
            disabled: !controls.commitComponents, apply: controls.apply,
        } : null}>
            <WorkspaceSplitView sidebar={sidebar} sidebarCollapsed={sidebarCollapsed} minCanvasWidth={650}>
                <EditorCanvas
                    editor={editor}
                    saved={saved}
                    onBack={onBack}
                    onToggleSidebar={sidebarCollapsed ? openAssistant : closeAssistant}
                />
            </WorkspaceSplitView>
            {assistant.separate && (
                <SeparatePreview
                    document={assistant.separate.document}
                    feedback={assistant.separate.feedback}
                    sourceNames={sourceNames}
                    onClose={assistant.dismissSeparate}
                    onPendingChange={setDialogPending}
                />
            )}
            {assistant.review && <EditReviewDialog review={assistant.review} onClose={assistant.dismissReview} />}
            {setup && (
                <CreateSetupDialog
                    initial={setup}
                    selectedIds={assistant.selectedIds}
                    providers={aiModel.providers.data}
                    onDirtyChange={setDialogDirty}
                    onPendingChange={setDialogPending}
                    onConfirm={assistant.onConfirmSources}
                    onClose={() => setSetup(null)}
                />
            )}
            <WorkspaceEditorConfirmations
                discardOpen={discardOpen}
                overwriteOpen={overwriteOpen}
                setDiscardOpen={setDiscardOpen}
                setOverwriteOpen={setOverwriteOpen}
                onDiscardNew={onDiscardNew}
                saveDraft={saveDraft}
            />
        </SqlHost>
    )
}

function WorkspaceEditorConfirmations({ discardOpen, overwriteOpen, setDiscardOpen, setOverwriteOpen, onDiscardNew, saveDraft }: {
    discardOpen: boolean
    overwriteOpen: boolean
    setDiscardOpen: (open: boolean) => void
    setOverwriteOpen: (open: boolean) => void
    onDiscardNew?: () => void
    saveDraft: () => void
}) {
    return (
        <>
            <ConfirmDialog
                open={discardOpen}
                onOpenChange={setDiscardOpen}
                title="放弃这次生成的工作台？"
                description="当前草稿会被丢弃，对话会保留在创建页。已保存的工作台不受影响。"
                confirmLabel="放弃修改"
                cancelLabel="继续编辑"
                onConfirm={() => {
                    setDiscardOpen(false)
                    onDiscardNew?.()
                }}
            />
            <ConfirmDialog
                open={overwriteOpen}
                onOpenChange={setOverwriteOpen}
                title="用当前草稿覆盖工作台？"
                description="已读取其他设备保存的新版本。确认后将以当前草稿替换该版本。"
                confirmLabel="确认覆盖"
                cancelLabel="继续检查草稿"
                onConfirm={() => {
                    setOverwriteOpen(false)
                    saveDraft()
                }}
            />
        </>
    )
}
