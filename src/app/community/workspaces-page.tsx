import { useEffect, useRef, useState } from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { ArrowLeft, Check, Loader2, PanelRightClose, PanelRightOpen, RotateCcw } from "lucide-react"
import { ConfirmDialog } from "@/components/common/confirm-dialog"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { WorkspaceSplitView } from "@/components/workspace/workspace-split-view"
import { ApiError, api, apiErrorMessage, getSources } from "@/services/community-api"
import type { LiveWorkspace } from "@/services/community-api"
import type { WorkspaceDocument } from "@/shared/workspace-schema"
import type { AiModelSelection } from "@/shared/ai-settings"
import { AiModelSelect } from "./ai-model-select"
import { useAiModelSelection } from "./use-ai-model-selection"
import { LiveAiSidebar } from "./ai-sidebar"
import type { AiMessage } from "./ai-sidebar"
import { selectedCountFeedback } from "./count-draft-changes"
import { getCountDisplayView } from "./count-display-registry"
import { CreateWorkspace } from "./create-workspace"
import { LiveSourcePicker } from "./source-picker"
import { WorkspaceCatalog } from "./workspace-catalog"
import { LiveWorkspaceComponents } from "./workspace-components"
import { WorkspaceDraftChanges } from "./workspace-draft-changes"
import { workspaceInteractionKey } from "./workspace-filter-state"

export type LiveWorkspaceSelection = LiveWorkspace | "new" | null

export function LiveWorkspacesPage({
    selected,
    onSelect,
    onSaved,
    onAddSource,
    onDirtyChange,
    onAiSettings,
}: {
    selected: LiveWorkspaceSelection
    onSelect: (selection: LiveWorkspaceSelection) => void
    onSaved: (workspace: LiveWorkspace) => void
    onAddSource: () => void
    onDirtyChange: (dirty: boolean) => void
    onAiSettings: () => void
}) {
    const [generated, setGenerated] = useState<{ document: WorkspaceDocument; sourceIds: string[]; aiModel?: AiModelSelection } | null>(
        null,
    )
    if (!selected) return <WorkspaceCatalog onCreate={() => onSelect("new")} onOpen={onSelect} />
    if (selected === "new" && !generated)
        return (
            <CreateWorkspace
                onCreated={(document, sourceIds, aiModel) => setGenerated({ document, sourceIds, aiModel })}
                onAddSource={onAddSource}
                onDirtyChange={onDirtyChange}
                onAiSettings={onAiSettings}
            />
        )
    return (
        <WorkspaceEditor
            saved={selected === "new" ? null : selected}
            initialDocument={generated?.document}
            initialSourceIds={generated?.sourceIds}
            initialAiModel={generated?.aiModel}
            onSaved={onSaved}
            onBack={() => onSelect(null)}
            onDiscardNew={() => setGenerated(null)}
            onAddSource={onAddSource}
            onDirtyChange={onDirtyChange}
            onAiSettings={onAiSettings}
        />
    )
}

function WorkspaceEditor({
    saved,
    initialDocument,
    initialSourceIds,
    initialAiModel,
    onSaved,
    onBack,
    onDiscardNew,
    onAddSource,
    onDirtyChange,
    onAiSettings,
}: {
    saved: LiveWorkspace | null
    initialDocument?: WorkspaceDocument
    initialSourceIds?: string[]
    initialAiModel?: AiModelSelection
    onSaved: (workspace: LiveWorkspace) => void
    onBack: () => void
    onDiscardNew?: () => void
    onAddSource: () => void
    onDirtyChange: (dirty: boolean) => void
    onAiSettings: () => void
}) {
    const aiModel = useAiModelSelection(initialAiModel)
    const client = useQueryClient()
    const sources = useQuery({ queryKey: ["live-sources"], queryFn: getSources })
    const [draft, setDraft] = useState<WorkspaceDocument | null>(saved?.document ?? initialDocument ?? null)
    const [selectedSources, setSelectedSources] = useState<string[]>(
        saved ? [...new Set(saved.document.queries.map((query) => query.datasourceId))] : (initialSourceIds ?? []),
    )
    const [targetId, setTargetId] = useState<string | null>(null)
    const [instructions, setInstructions] = useState(new Map<string | null, string>())
    const instructionRef = useRef<HTMLTextAreaElement>(null)
    const target = draft?.components.find((component) => component.id === targetId && component.type === "count")
    const instruction = instructions.get(targetId) ?? ""
    const [sidebarCollapsed, setSidebarCollapsed] = useState(saved?.document.version === 2)
    const [pickerOpen, setPickerOpen] = useState(false)
    const [discardOpen, setDiscardOpen] = useState(false)
    const [overwriteOpen, setOverwriteOpen] = useState(false)
    const [requiresOverwrite, setRequiresOverwrite] = useState(false)
    const [messages, setMessages] = useState<AiMessage[]>([
        {
            role: "assistant",
            text: "工作台已生成。告诉我你想调整什么，我会先更新预览；保存后修改才会生效。",
        },
    ])
    const dirty = draft !== null && JSON.stringify(draft) !== JSON.stringify(saved?.document ?? null)
    const missingDisplay = (saved?.document ?? draft)?.components.find(
        (component) => component.type === "count" && component.display && !getCountDisplayView(component.display.type),
    )
    const editBlocked = missingDisplay?.type === "count" && missingDisplay.display
        ? `请恢复展示组件 ${missingDisplay.display.type} 后再修改工作台。`
        : undefined
    const savedVersion = saved && !dirty ? { id: saved.id, revision: saved.revision } : undefined
    const sourceNames = new Map(sources.data?.map((source) => [source.id, source.name]))

    useEffect(() => {
        onDirtyChange(dirty)
        return () => onDirtyChange(false)
    }, [dirty, onDirtyChange])
    useEffect(() => {
        if (!dirty) return
        const warn = (event: BeforeUnloadEvent) => {
            event.preventDefault()
            event.returnValue = ""
        }
        window.addEventListener("beforeunload", warn)
        return () => window.removeEventListener("beforeunload", warn)
    }, [dirty])

    const generate = useMutation({
        mutationFn: (request: {
            instruction: string
            datasourceIds: string[]
            aiModel?: AiModelSelection
            current: WorkspaceDocument
            targetComponentId?: string
        }) =>
            api<{ document: WorkspaceDocument }>("/ai/generate", {
                method: "POST",
                body: request,
            }),
    })
    const save = useMutation({
        mutationFn: () =>
            saved
                ? api<LiveWorkspace>("/workspaces/" + saved.id, { method: "PUT", body: { revision: saved.revision, document: draft } })
                : api<LiveWorkspace>("/workspaces", { method: "POST", body: draft }),
        onSuccess: (workspace) => {
            if (!saved) setSidebarCollapsed(true)
            setDraft(workspace.document)
            setTargetId(null)
            setRequiresOverwrite(false)
            void client.invalidateQueries({ queryKey: ["live-workspaces"] })
        },
    })
    const refreshSaved = useMutation({
        mutationFn: (id: string) => api<LiveWorkspace>(`/workspaces/${encodeURIComponent(id)}`),
        onSuccess: (workspace) => {
            setRequiresOverwrite(JSON.stringify(workspace.document) !== JSON.stringify(draft))
            save.reset()
            void client.invalidateQueries({ queryKey: ["live-workspaces"] })
        },
    })
    // A view that was left while a request was pending must not change the current selection.
    const saveDraft = () => save.mutate(undefined, { onSuccess: onSaved })
    const missingOnServer = save.error instanceof ApiError && save.error.code === "workspace_missing_display"
    const saveConflict = save.error instanceof ApiError && save.error.status === 409 && !missingOnServer
    const busy = generate.isPending || save.isPending || refreshSaved.isPending
    function selectTarget(id: string | null) {
        if (busy || editBlocked) return
        setTargetId(id)
        setSidebarCollapsed(false)
        generate.reset()
        requestAnimationFrame(() => instructionRef.current?.focus())
    }
    const submit = () => {
        const text = instruction.trim()
        if (!draft || editBlocked || !text || !selectedSources.length || busy || (targetId && !target)) return
        setMessages((current) => [...current, { role: "user", text: target ? `「${target.title}」 ${text}` : text }])
        generate.mutate({
            instruction: text,
            datasourceIds: selectedSources,
            aiModel: aiModel.selection,
            current: draft,
            ...(target ? { targetComponentId: target.id } : {}),
        }, {
            onSuccess: ({ document }) => {
                setDraft(document)
                setInstructions((current) => new Map(current).set(targetId, ""))
                const feedback = target
                    ? selectedCountFeedback(draft, document, target.id)
                    : "工作台预览已更新，请检查后保存修改。"
                setMessages((current) => [...current, { role: "assistant", text: feedback }])
            },
        })
    }
    const discard = () => {
        if (!saved) {
            setDiscardOpen(true)
            return
        }
        setDraft(saved.document)
        setTargetId(null)
        setInstructions(new Map())
        generate.reset()
        setSelectedSources([...new Set(saved.document.queries.map((query) => query.datasourceId))])
        setRequiresOverwrite(false)
        save.reset()
        refreshSaved.reset()
    }
    const sidebar = (
        <LiveAiSidebar
            messages={messages}
            instruction={instruction}
            instructionRef={instructionRef}
            targetTitle={target?.title}
            onClearTarget={() => selectTarget(null)}
            sourceCount={selectedSources.length}
            pending={generate.isPending}
            disabled={!!editBlocked || save.isPending || refreshSaved.isPending}
            modelControl={
                <AiModelSelect
                    {...aiModel}
                    disabled={generate.isPending || save.isPending || refreshSaved.isPending}
                    onOpenSettings={onAiSettings}
                />
            }
            error={editBlocked ?? (generate.isError ? apiErrorMessage(generate.error, "生成修改失败，请稍后重试。") : null)}
            onInstructionChange={(value) => {
                setInstructions((current) => new Map(current).set(targetId, value))
                if (generate.isError) generate.reset()
            }}
            onChooseSources={() => setPickerOpen(true)}
            onSubmit={submit}
        />
    )

    return (
        <>
            <WorkspaceSplitView sidebar={sidebar} sidebarCollapsed={sidebarCollapsed} footer={null}>
                <div className="mx-auto w-full max-w-(--spacing-page) px-6 pt-5 pb-8 max-[700px]:px-4">
                    <div className="sticky top-0 z-10 -mx-2 flex flex-wrap items-center gap-2 border-b border-border bg-background px-2 py-3">
                        <Button type="button" variant="ghost" size="icon-sm" aria-label="返回工作台列表" onClick={onBack}>
                            <ArrowLeft aria-hidden="true" />
                        </Button>
                        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                            <h1 className="truncate text-card-title font-medium">{draft?.title ?? "创建工作台"}</h1>
                            {dirty && (
                                <Badge variant="outline" className="border-warning-border bg-warning-soft font-normal text-warning">
                                    未保存草稿
                                </Badge>
                            )}
                            <span className="text-caption text-muted-foreground">{selectedSources.length} 个数据源</span>
                        </div>
                        <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            aria-controls="workspace-ai-panel"
                            aria-expanded={!sidebarCollapsed}
                            onClick={() => setSidebarCollapsed((collapsed) => !collapsed)}
                        >
                            {sidebarCollapsed ? <PanelRightOpen aria-hidden="true" /> : <PanelRightClose aria-hidden="true" />}
                            {sidebarCollapsed ? "展开 AI" : "收起 AI"}
                        </Button>
                        {dirty && (
                            <>
                                <Button
                                    type="button"
                                    variant="outline"
                                    size="sm"
                                    onClick={discard}
                                    disabled={save.isPending || generate.isPending || refreshSaved.isPending}
                                >
                                    <RotateCcw aria-hidden="true" />
                                    放弃修改
                                </Button>
                                <Button
                                    type="button"
                                    size="sm"
                                    onClick={() => (requiresOverwrite ? setOverwriteOpen(true) : saveDraft())}
                                    disabled={!!editBlocked || save.isPending || generate.isPending || refreshSaved.isPending || saveConflict}
                                >
                                    {save.isPending ? (
                                        <Loader2 className="animate-spin" aria-hidden="true" />
                                    ) : (
                                        <Check aria-hidden="true" />
                                    )}
                                    {save.isPending ? "保存中…" : saved ? "保存修改" : "保存工作台"}
                                </Button>
                            </>
                        )}
                    </div>
                    {save.isError && (
                        <div className="flex flex-wrap items-center gap-3 pt-4 text-label text-destructive">
                            <p role="alert">
                                {missingOnServer
                                    ? save.error.message
                                    : saveConflict
                                      ? "工作台已在其他设备更新。草稿已保留，读取当前版本后可以比较变更并重新保存。"
                                      : "保存失败，草稿已保留，请重试。"}
                            </p>
                            {saveConflict && saved && (
                                <Button
                                    type="button"
                                    size="sm"
                                    variant="outline"
                                    disabled={refreshSaved.isPending || generate.isPending}
                                    onClick={() => refreshSaved.mutate(saved.id, { onSuccess: onSaved })}
                                >
                                    {refreshSaved.isPending ? "正在读取…" : "读取当前版本"}
                                </Button>
                            )}
                        </div>
                    )}
                    {refreshSaved.isError && <p role="alert" className="pt-2 text-label text-destructive">无法读取当前版本，草稿仍保留。请重试。</p>}
                    {saved && draft && dirty && (saved.document.version === 2 || draft.version === 2 || requiresOverwrite) && (
                        <WorkspaceDraftChanges previous={saved.document} draft={draft} sourceNames={sourceNames} />
                    )}
                    {draft ? (
                        <LiveWorkspaceComponents
                            key={workspaceInteractionKey(draft)}
                            document={draft}
                            savedVersion={savedVersion}
                            sourceNames={sourceNames}
                            editCount={{ targetId, disabled: !!editBlocked || busy, select: selectTarget }}
                        />
                    ) : (
                        <p className="py-8 text-label text-muted-foreground">工作台草稿不可用，请返回创建入口。</p>
                    )}
                </div>
            </WorkspaceSplitView>
            {pickerOpen && (
                <LiveSourcePicker
                    sources={sources.data ?? []}
                    selectedIds={selectedSources}
                    onClose={() => setPickerOpen(false)}
                    onConfirm={setSelectedSources}
                    onAdd={onAddSource}
                />
            )}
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
