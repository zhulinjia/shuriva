import { workspaceSourceIds } from "@shared/workspace-sources"
import { lazy, Suspense, useState, type ReactNode, type RefObject } from "react"
import { ArrowLeft, Check, ClipboardList, Eye, Loader2, PanelRightClose, PanelRightOpen, Pencil, RotateCcw } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { MobileNavigation } from "../layout/community-sidebar"
import { WorkspaceLayoutEditor } from "./workspace-layout-editor"
import { WorkspaceHistoryControls } from "./workspace-history-controls"
import { WorkspaceTitle, type TitleEdit } from "./workspace-title"
import type { useWorkspaceDraft, OnWorkspaceRestored } from "./use-workspace-draft"
import type { WorkspaceDocument } from "@shared/schemas/workspace"
import type { EditTarget } from "@/components/workspace-blocks/container/panel-context"

const OperationHistory = lazy(() => import("./workspace-operation-history"))

function OperationHistoryButton({ id, disabled }: { id: string; disabled: boolean }) {
    const [open, setOpen] = useState(false)
    return <>
        <Button variant="ghost" size="icon-sm" title="操作记录" aria-label="操作记录" disabled={disabled} onClick={() => setOpen(true)}>
            <ClipboardList aria-hidden />
        </Button>
        {open && <Suspense fallback={<span role="status">正在打开…</span>}>
            <OperationHistory workspaceId={id} close={() => setOpen(false)} />
        </Suspense>}
    </>
}

type ToolbarProps = {
    using: boolean
    modeLocked: boolean
    onToggleMode: () => void
    session: ReturnType<typeof useWorkspaceDraft>
    sourceNames: ReadonlyMap<string, string>
    apiEditor: ReactNode
    titleEdit: TitleEdit
    onLayoutChange?: (document: WorkspaceDocument) => void
    editTarget: EditTarget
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
}

function ToolbarTitle({ session, titleEdit, onBack, editBlocked, busy, showAutoSaved, using }: ToolbarProps) {
    const { draft, dirty } = session
    const editingTitle = titleEdit.value !== null
    const boundSourceCount = draft ? workspaceSourceIds(draft).length : 0
    return (
        <div
            className="flex min-w-[min(100%,18rem)] flex-1 items-center gap-2 @max-xl:data-[wide=true]:basis-full"
            data-wide={dirty || editingTitle}
        >
            <MobileNavigation />
            <Button type="button" variant="ghost" size="icon-sm" aria-label="返回工作台列表" onClick={onBack}>
                <ArrowLeft aria-hidden="true" />
            </Button>
            {using ? <h1 className="truncate text-card-title font-medium" title={draft?.title}>{draft?.title}</h1> : <WorkspaceTitle
                title={draft?.title ?? "创建工作台"}
                disabled={!draft || editBlocked || busy || session.editingLocked}
                edit={titleEdit}
                onApply={session.rename}
            />}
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
                    title="工作台查询和操作实际使用的数据源"
                >
                    已绑定 {boundSourceCount} 个数据源
                </span>
            )}
        </div>
    )
}

function DraftActions({ session, onDiscard, onSave, busy, editBlocked, hasSavedVersion }: ToolbarProps) {
    return (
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
    )
}

function SaveFailure({ session, hasSavedVersion, busy, onRestored }: ToolbarProps) {
    return (
        <>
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

function ModeSwitch({ using, modeLocked, onToggleMode }: ToolbarProps) {
    const label = using ? "返回编辑模式" : "进入使用模式"
    return (
        <Button type="button" size="sm" variant={using ? "outline" : "ghost"} aria-label={label}
            className="@max-sm:size-8 @max-sm:px-0" disabled={modeLocked} onClick={onToggleMode}
            title={using ? label : "进入使用模式，收起编辑工具，保留当前筛选和分页"}>
            {using ? <Pencil aria-hidden /> : <Eye aria-hidden />}
            <span className="@max-sm:sr-only">{using ? "编辑" : "使用"}</span>
        </Button>
    )
}

export function WorkspaceEditorToolbar(props: ToolbarProps) {
    const {
        session, sourceNames, apiEditor, titleEdit, onLayoutChange, hasSavedVersion,
        busy, editBlocked, sidebarCollapsed, toggleRef, onToggleSidebar, onRestored, using,
    } = props
    const { draft, dirty } = session
    const editingTitle = titleEdit.value !== null
    return (
        <>
            <div className="sticky top-0 z-10 -mx-2 flex flex-wrap items-center gap-x-2 gap-y-1 border-b bg-background px-2 py-2">
                <ToolbarTitle {...props} />
                {!using && !editingTitle && apiEditor}
                {!using && draft && !!draft.components.length && !editingTitle && (
                    <WorkspaceLayoutEditor document={draft} onApply={onLayoutChange} target={props.editTarget} sourceNames={sourceNames} />
                )}
                {!using && hasSavedVersion && !dirty && !editingTitle && (
                    <WorkspaceHistoryControls
                        session={session} sourceNames={sourceNames} disabled={busy || editBlocked} onRestored={onRestored}
                    />
                )}
                {session.savedId && !dirty && !editingTitle &&
                    <OperationHistoryButton key={session.savedId} id={session.savedId} disabled={busy || session.editingLocked} />}
                {hasSavedVersion && !dirty && !editingTitle && <ModeSwitch {...props} />}
                {!using && <Button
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
                </Button>}
                {dirty && !session.saving && <DraftActions {...props} />}
            </div>
            <SaveFailure {...props} />
        </>
    )
}
