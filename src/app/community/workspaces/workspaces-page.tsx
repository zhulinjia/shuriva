import { TransformHost } from "./runtime/transforms/host"
import { sessionQuery } from "../auth/session-query"
import { labelSources } from "@shared/datasource-labels"
import type { WorkspaceInputs } from "./workspace-inputs"
import { useReportDirty, useReportPending } from "../use-report-dirty"
import type { LiveWorkspaceSelection } from "../navigation"
import { datasourceListQuery } from "../queries"
import { useRef, useState } from "react"
import type { RefObject } from "react"
import { useQuery } from "@tanstack/react-query"
import { ArrowLeft, Check, Loader2, PanelRightClose, PanelRightOpen, RotateCcw } from "lucide-react"
import { ConfirmDialog } from "@/components/common/confirm-dialog"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { WorkspaceSplitView } from "@/components/layout/workspace-split-view"
import { useWorkspaceAssistant } from "./use-workspace-assistant"
import type { StoredWorkspace } from "@shared/schemas/workspace-response"
import type { WorkspaceDocument } from "@shared/schemas/workspace"
import type { AssistantTurn } from "@shared/schemas/assistant-turn"
import { useWorkspaceDraft, type OnWorkspaceRestored } from "./use-workspace-draft"
import { useAiModelSelection } from "../ai/use-ai-model-selection"
import { LiveAiSidebar } from "./ai-sidebar"
import { getCountDisplayView } from "@/components/workspace-blocks/count/count-display-registry"
import { CreateWorkspace } from "./create-workspace"
import { CreateSetupDialog, type SetupAction } from "./create-setup-dialog"
import { WorkspaceCatalog } from "./workspace-catalog"
import { WorkspacePreview, SeparatePreview } from "./workspace-preview"
import type { AssistantReply } from "./use-assistant-turn"
import { WorkspaceDraftChanges } from "./workspace-draft-changes"
import { MobileNavigation } from "../layout/community-sidebar"
import { WorkspaceLayoutEditor } from "./workspace-layout-editor"
import { WorkspaceHistoryControls } from "./workspace-history-controls"
import { WorkspaceTitle, type TitleEdit } from "./workspace-title"
import { SqlHost } from "./database/host"
import { EditReviewDialog } from "./edit-review"

type CommitComponents = (components: Extract<WorkspaceDocument, { version: 2 }>["components"]) => void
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
    const [generated, setGenerated] = useState<{ document: WorkspaceDocument; sourceIds: string[]; aiModel?: AiModelSelection; answer?: AssistantReply } | null>(
        null,
    )
    if (!selected) return <WorkspaceCatalog onCreate={() => onSelect("new")} onOpen={onSelect} />
    if (selected === "new" && !generated)
        return (
            <CreateWorkspace
                inputs={inputs}
                onPendingChange={onPendingChange}
                onCreated={({ document }, answer, sourceIds, aiModel) => setGenerated({ document, sourceIds, aiModel, answer })}
                onSqlCreated={document => setGenerated({ document, sourceIds: document.queries.map(q => q.datasourceId) })}
                onDirtyChange={onDirtyChange}
            />
        )
    return (
        <WorkspaceEditor
            inputs={inputs}
            onPendingChange={onPendingChange}
            saved={selected === "new" ? null : selected}
            initialDocument={generated?.document}
            initialAnswer={generated?.answer}
            initialSourceIds={generated?.sourceIds}
            initialAiModel={generated?.aiModel}
            onSaved={onSaved}
            onBack={() => onSelect(null)}
            onDiscardNew={() => setGenerated(null)}
            onDirtyChange={onDirtyChange}
        />
    )
}

type WorkspaceEditorProps = {
    saved: StoredWorkspace | null
    initialDocument?: WorkspaceDocument
    initialAnswer?: AssistantReply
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

function WorkspaceEditor(props: WorkspaceEditorProps) {
    const { saved, initialDocument, initialSourceIds, initialAiModel } = props
    const { onSaved, onBack, onDiscardNew, onDirtyChange } = props
    const [sidebarView, setSidebarView] = useState<"hidden" | "prompt" | "open">(saved ? "hidden" : "prompt")
    const sidebarCollapsed = sidebarView === "hidden"
    const toggleRef = useRef<HTMLButtonElement>(null)
    const aiModel = useAiModelSelection(initialAiModel, !sidebarCollapsed)
    const sources = useQuery(datasourceListQuery)
    const session = useWorkspaceDraft(saved, initialDocument, onSaved)
    const scripts = useQuery({ ...sessionQuery, enabled: false }).data?.browserTransforms === true
    const { draft, dirty, requiresOverwrite } = session
    const [titleInput, setTitleInput] = useState<string | null>(null)
    const titleChanged = titleInput !== null && titleInput.trim() !== draft?.title
    const [setup, setSetup] = useState<SetupAction | null>(null)
    const [dialogPending, setDialogPending] = useState(false)
    const [dialogDirty, setDialogDirty] = useState(false)
    const [discardOpen, setDiscardOpen] = useState(false)
    const [overwriteOpen, setOverwriteOpen] = useState(false)
    const editBlocked = editingBlockReason(saved?.document ?? draft)
    const sourceNames = new Map(labelSources(sources.data ?? []).map((source) => [source.id, source.name]))

    const assistant = useWorkspaceAssistant({
        inputs: props.inputs,
        workspaceId: session.savedId,
        revision: session.revision,
        localRevision: session.localRevision,
        dirty,
        initialAnswer: props.initialAnswer,
        draft,
        sourceNames,
        initialSourceIds,
        aiModel: aiModel.providers.isSuccess && aiModel.providers.fetchStatus !== "paused" ? aiModel.current?.value : undefined,
        savingOrRefreshing: session.saving || session.refreshing || titleInput !== null,
        editingLocked: session.editingLocked,
        editBlocked,
        onApply: session.applyGenerated,
        onExpand: () => setSidebarView("open"),
        onChooseSources: () => setSetup("picker"),
    })
    const { busy } = assistant
    useReportDirty(dirty || dialogDirty || titleChanged, onDirtyChange)
    useReportPending(session.saving || dialogPending, props.onPendingChange)

    const commitComponents: CommitComponents | undefined = draft?.version === 2 && !busy && !editBlocked && !session.editingLocked
        ? (components) => {
            if (session.applyGenerated({ ...draft, components })) assistant.tableEdited()
        } : undefined
    const { saveDraft } = session
    const discard = () => {
        if (!saved) {
            setDiscardOpen(true)
            return
        }
        session.restore()
        assistant.restore()
    }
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
            promptOnly={sidebarView === "prompt" && !assistant.sidebar.error}
            onExpand={openAssistant}
            onCollapse={closeAssistant}
            model={{ ...aiModel, disabled: busy, recovery: assistant.recovery, onOpenSettings: () => setSetup("model") }}
        />
    )

    return (
        <SqlHost value={draft?.version === 2 ? {
            sources: sourceNames, document: draft, workspace: saved ? { id: saved.id, revision: saved.revision } : undefined,
            disabled: !commitComponents || !!titleInput || session.saving,
            apply(document) { if (session.applyGenerated(document)) assistant.tableEdited() },
        } : null}>
            <WorkspaceSplitView sidebar={sidebar} sidebarCollapsed={sidebarCollapsed} minCanvasWidth={650}>
                <div className="@container mx-auto w-full max-w-(--spacing-page) px-4 pb-3 max-[880px]:px-3">
                    <WorkspaceEditorToolbar
                        session={session}
                        sourceNames={sourceNames}
                        onLayoutChange={commitComponents}
                        titleEdit={{ value: titleInput, setValue: setTitleInput }}
                        hasSavedVersion={!!saved}
                        busy={busy}
                        editBlocked={!!editBlocked}
                        showAutoSaved={session.autoSaved && !busy && !assistant.turnFailed}
                        sidebarCollapsed={sidebarCollapsed}
                        toggleRef={toggleRef}
                        onToggleSidebar={sidebarCollapsed ? openAssistant : closeAssistant}
                        onBack={onBack}
                        onDiscard={discard}
                        onSave={() => (requiresOverwrite ? setOverwriteOpen(true) : saveDraft())}
                        onRestored={assistant.historyApplied}
                    />
                    {saved && draft && dirty && !session.saving && (
                        <WorkspaceDraftChanges previous={saved.document} draft={draft} sourceNames={sourceNames} />
                    )}
                    {session.previewDocument ? (
                        <TransformHost value={{ enabled: scripts, commit: session.commitScript,
                            candidate: assistant.proposal.current?.checking ? undefined : assistant.proposal.current?.value.candidate,
                            proposalRef: assistant.proposal.current?.value.ref, note: assistant.proposal.current?.note,
                            dismiss: (applied) => assistant.scriptFinished(!!applied),
                            locked: busy || !!editBlocked || session.editingLocked || (!!saved && dirty) }}>
                        <WorkspacePreview
                            document={session.previewDocument}
                            displayTitle={draft?.title}
                            live={assistant.liveDraft}
                            saved={saved}
                            actionsEnabled={!!saved && !dirty && !busy && !session.editingLocked && sidebarCollapsed}
                            sourceNames={sourceNames}
                            editCount={assistant.editCount}
                            commitBlock={draft?.version === 2 && commitComponents
                                ? (block) => commitComponents(draft.components.map((item) => item.id === block.id ? block : item))
                                : undefined}
                        />
                        </TransformHost>
                    ) : (
                        <p className="py-8 text-label text-muted-foreground">工作台草稿不可用，请返回创建入口。</p>
                    )}
                </div>
            </WorkspaceSplitView>
            {assistant.separate && (
                <SeparatePreview
                    document={assistant.separate.document}
                    live={assistant.separate.presentation === "live"}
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
                description="当前草稿和对话会被丢弃，已保存的工作台不受影响。"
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

function WorkspaceEditorToolbar({
    session,
    sourceNames,
    titleEdit,
    onLayoutChange,
    hasSavedVersion,
    busy,
    editBlocked,
    showAutoSaved,
    sidebarCollapsed,
    toggleRef,
    onToggleSidebar,
    onBack,
    onDiscard,
    onSave,
    onRestored,
}: {
    session: ReturnType<typeof useWorkspaceDraft>
    sourceNames: ReadonlyMap<string, string>
    titleEdit: TitleEdit
    onLayoutChange?: CommitComponents
    hasSavedVersion: boolean
    busy: boolean
    editBlocked: boolean
    showAutoSaved: boolean
    sidebarCollapsed: boolean
    toggleRef: RefObject<HTMLButtonElement | null>
    onToggleSidebar: () => void
    onBack: () => void
    onDiscard: () => void
    onSave: () => void
    onRestored: OnWorkspaceRestored
}) {
    const { draft, dirty } = session
    const editingTitle = titleEdit.value !== null
    const boundSourceCount = new Set(draft?.queries.map((query) => query.datasourceId)).size
    return (
        <>
            <div className="sticky top-0 z-10 -mx-2 flex flex-wrap items-center gap-x-2 gap-y-1 border-b bg-background px-2 py-2">
                <div
                    className="flex min-w-[min(100%,18rem)] flex-1 items-center gap-2 @max-xl:data-[wide=true]:basis-full"
                    data-wide={dirty || editingTitle}
                >
                    <MobileNavigation />
                    <Button type="button" variant="ghost" size="icon-sm" aria-label="返回工作台列表" onClick={onBack}>
                        <ArrowLeft aria-hidden="true" />
                    </Button>
                    <WorkspaceTitle
                        title={draft?.title ?? "创建工作台"}
                        disabled={!draft || editBlocked || busy || session.editingLocked}
                        edit={titleEdit}
                        onApply={session.rename}
                    />
                    {!editingTitle && (session.saving || showAutoSaved) && (
                        <span role="status" className="inline-flex shrink-0 items-center gap-1 text-caption text-muted-foreground @max-sm:sr-only">
                            {session.saving ? <Loader2 aria-hidden="true" className="size-3 animate-spin" /> : <Check aria-hidden="true" className="size-3" />}
                            {session.saving ? "保存中…" : session.direction ? (
                                { undo: "已撤销", redo: "已重做", restore: "已恢复" }[session.direction]
                            ) : "已自动保存"}
                        </span>
                    )}
                    {!editingTitle && dirty && !session.saving && (
                        <Badge variant="outline" className="border-warning-border bg-warning-soft font-normal text-warning">
                            未保存草稿
                        </Badge>
                    )}
                    {!editingTitle && (
                        <span
                            className="shrink-0 text-caption whitespace-nowrap text-muted-foreground @max-xl:sr-only"
                            title="工作台查询实际使用的数据源"
                        >
                            已绑定 {boundSourceCount} 个数据源
                        </span>
                    )}
                </div>
                {draft?.version === 2 && !editingTitle && (
                    <WorkspaceLayoutEditor components={draft.components} onApply={onLayoutChange} />
                )}
                {hasSavedVersion && !dirty && !editingTitle && (
                    <WorkspaceHistoryControls
                        session={session} sourceNames={sourceNames} disabled={busy || editBlocked} onRestored={onRestored}
                    />
                )}
                <Button
                    ref={toggleRef}
                    className="ml-auto @max-sm:size-8 @max-sm:px-0"
                    type="button"
                    variant="outline"
                    size="sm"
                    aria-controls="workspace-ai-panel"
                    aria-expanded={!sidebarCollapsed}
                    onClick={onToggleSidebar}
                >
                    {sidebarCollapsed ? <PanelRightOpen aria-hidden="true" /> : <PanelRightClose aria-hidden="true" />}
                    <span className="@max-sm:sr-only">{sidebarCollapsed ? "展开 AI" : "收起 AI"}</span>
                </Button>
                {dirty && !session.saving && (
                    <>
                        <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={onDiscard}
                            disabled={busy || session.conflict}
                        >
                            <RotateCcw aria-hidden="true" />
                            放弃修改
                        </Button>
                        <Button
                            type="button"
                            size="sm"
                            onClick={onSave}
                            disabled={editBlocked || busy || session.conflict || session.createUncertain}
                        >
                            <Check aria-hidden="true" />
                            {hasSavedVersion ? "保存修改" : "保存工作台"}
                        </Button>
                    </>
                )}
            </div>
            {session.saveError && (
                <div className="flex flex-wrap items-center gap-3 pt-4 text-label text-destructive">
                    <p role="alert">{session.saveError}</p>
                    {session.conflict && hasSavedVersion && (
                        <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled={busy}
                            onClick={() => session.readLatest(onRestored)}
                        >
                            {session.refreshing ? "正在读取…" : "读取当前版本"}
                        </Button>
                    )}
                </div>
            )}
            {session.refreshFailed && <p role="alert" className="pt-2 text-label text-destructive">无法读取当前版本，草稿仍保留。请重试。</p>}
        </>
    )
}
