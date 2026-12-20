import { DraftLogContext, type DraftLog } from "./draft-log"
import { createClientId } from "@/lib/client-id"
import { WorkspaceSections } from "@/components/workspace-blocks/container/workspace-sections"
import { BlockIssue, useBlockStatus } from "@/components/workspace-blocks/shared/block-status"
import { hiddenComponentIds } from "./component-management"
import { viewLabels } from "@shared/schemas/workspace-blocks/record-view"
import { lazy, Suspense, useState } from "react"
import type { ComponentProps } from "react"
import type { StoredWorkspace } from "@shared/schemas/workspace-response"
import type { ActionBinding } from "@shared/schemas/action-binding"
import type { WorkspaceDocument } from "@shared/schemas/workspace"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { useReportPending } from "../use-report-dirty"
import { useWorkspaceDraft } from "./use-workspace-draft"
import { workspaceCells } from "./workspace-grid"
import { LiveWorkspaceComponents } from "./runtime/workspace-components"
import { describeChart, describeGrouping, describeRowsFrom, displayField } from "@/components/workspace-blocks/shared/query-description"

const types = { table: "表格", count: "计数", detail: "详情", metric: "指标" }
const ActionPanel = lazy(() => import("./api-actions/panel"))

function describeAction(action: ActionBinding) {
    switch (action.operation) {
        case "support.note.update": return `按 ${action.keyField} 修改单条客服备注。`
        case "file.export": return "导出当前页获准字段为 CSV 文件。"
        case "refund.request": return `按 ${action.keyField} 申请退款（沙箱），不会发生真实退款。`
    }
}

function LayoutPreview({ document, sourceNames }: { document: WorkspaceDocument; sourceNames: ReadonlyMap<string, string> }) {
    const queries = new Map(document.queries.map((query) => [query.id, query]))
    return (
        <section aria-label="布局预览" className="@container/blocks grid min-w-0 grid-cols-12 gap-4">
            <WorkspaceSections cells={workspaceCells(document)}>{({ component, span }) => {
                const query = component.type === "placeholder" ? null : queries.get(component.queryId)
                if (component.type === "table" && component.form?.standalone) {
                    return <div className={`min-w-0 space-y-1 rounded-lg border bg-card p-4 wrap-anywhere ${span}`} key={component.id}>
                        <h2 className="text-label font-medium">{component.title}</h2>
                        <p className="text-caption text-muted-foreground">
                            {component.form.standalone === "form" ? "新增表单" : "新增按钮"} · 预览期间不可提交
                        </p>
                        <p className="text-label">{component.form.fields.map(item => item.label ?? item.field).join("、")}</p>
                    </div>
                }
                const labels = "fieldLabels" in component ? component.fieldLabels : undefined
                const grouping = describeGrouping(query ?? undefined, labels)
                const rowsFrom = describeRowsFrom(document, component)
                const detail = document.components.find(
                    (item) => item.type === "detail" && item.rowFrom?.componentId === component.id,
                )
                const actions = document.actions?.filter((action) => action.trigger.componentId === component.id)
                return (
                    <div className={`min-w-0 space-y-1 rounded-lg border bg-card p-4 wrap-anywhere ${span}`} key={component.id}>
                        <h2 className="text-label font-medium group-data-[same-title=true]/preview:hidden">{component.title}</h2>
                        {component.type === "placeholder" ? (
                            <p className="text-label text-muted-foreground">{component.description}</p>
                        ) : query && (
                            <>
                                <p className="text-caption text-muted-foreground">
                                    {component.type === "chart" ? describeChart(component) :
                                        "recordView" in component && component.recordView ? viewLabels[component.recordView.kind] : types[component.type]} ·{" "}
                                    {sourceNames.get(query.datasourceId) ?? query.datasourceId} / {query.table}
                                </p>
                                {"form" in component && component.form && <p className="text-caption">记录操作需要单独授权</p>}
                                {"pageFilters" in component && component.pageFilters && <p className="text-caption">
                                    页面筛选 · {component.pageFilters.map(control => control.label).join("、")}
                                </p>}
                                {grouping && <p className="text-caption text-muted-foreground">{grouping}</p>}
                                {rowsFrom && <p className="text-caption text-muted-foreground">{rowsFrom}</p>}
                                {detail && detail.type === "detail" && (
                                    <p className="text-caption text-muted-foreground">
                                        行详情 · {detail.title} · {queries.get(detail.queryId)?.fields.join("、")}
                                    </p>
                                )}
                                {actions?.map((action) => (
                                    <p key={action.id} className="text-caption text-muted-foreground">{describeAction(action)}预览期间不可执行。</p>
                                ))}
                                <div className="flex flex-wrap gap-1.5 pt-1">
                                    {query.fields.map((field) => {
                                        const column = component.type === "table" && "columns" in component
                                            ? component.columns?.find((item) => item.field === field) : undefined
                                        return <span key={field} title={field} className="rounded bg-muted px-2 py-1 text-caption">{column?.label ?? displayField(field, labels)}</span>
                                    })}
                                </div>
                            </>
                        )}
                    </div>
                )
            }}</WorkspaceSections>
        </section>
    )
}

export function WorkspacePreview({ live, displayTitle, apiActionsEnabled, receiptWorkspaceId, fileSources, ...props }: ComponentProps<typeof LiveWorkspaceComponents> & {
    live: boolean
    fileSources?: string[]
    apiActionsEnabled?: boolean
    receiptWorkspaceId?: string
    displayTitle?: string
}) {
    const [previewRequested, setPreviewRequested] = useState(false)
    // A local rename changes the heading, never the document used for reads or pagination.
    const { title } = props.document
    const hidden = hiddenComponentIds(props.document)
    const components = props.document.components.filter(item => !hidden.has(item.id))
    const allHidden = !components.length && hidden.size > 0
    useBlockStatus(allHidden && props.versionScope ? "ready" : undefined)
    const actions = props.document.apiActions
    const saved = !props.versionScope && props.saved?.document === props.document ? props.saved : null
    const receiptId = !props.versionScope && props.saved?.id === receiptWorkspaceId ? receiptWorkspaceId : undefined
    // A row detail has its own sheet title. Related tables still need their own headings.
    const blocks = components.filter(item => !(item.type === "detail" && item.rowFrom))
    const sameTitle = blocks.length === 1 && blocks[0]?.type === "table" && blocks[0].title === (displayTitle ?? title)
    return (
        <div className="group/preview contents" data-same-title={sameTitle}>
            {allHidden && <p className="py-4 text-label text-muted-foreground">
                {props.editTarget ? "所有组件已隐藏，可在「调整布局」中恢复显示。" : "所有组件已隐藏。"}
            </p>}
            {(!!actions?.length || !!receiptId) && <Suspense fallback={<><BlockIssue status="loading" /><p role="status">正在加载接口操作…</p></>}>
                <ActionPanel key={JSON.stringify([saved?.id, saved?.revision, actions])} actions={actions ?? []} receiptId={receiptId}
                    names={props.sourceNames} saved={saved} enabled={!!apiActionsEnabled} fileSources={fileSources} />
            </Suspense>}
            {!!components.length && (props.saved || live || previewRequested ? <LiveWorkspaceComponents {...props} /> : (
                <div className="grid gap-4 pt-4">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                        <p className="text-label text-muted-foreground">当前仅展示布局和数据绑定，尚未读取业务记录。</p>
                        <Button variant="outline" onClick={() => setPreviewRequested(true)}>打开实时预览</Button>
                    </div>
                    <LayoutPreview document={{ ...props.document, components }} sourceNames={props.sourceNames} />
                </div>
            ))}
        </div>
    )
}

type SeparatePreviewProps = {
    document: WorkspaceDocument
    live: boolean
    sourceNames: ReadonlyMap<string, string>
    onClose: () => void
    onPendingChange: (pending: boolean) => void
}

export function SeparatePreview(props: SeparatePreviewProps) {
    const [draft, setDraft] = useState<DraftLog>(() => ({ id: createClientId() }))
    // Keep the preview read-only and manual after saving. Only its read baseline changes.
    return <DraftLogContext value={draft}>
        <IndependentPreview {...props} onSaved={({ id, revision }) => setDraft({ baseline: { id, revision } })} />
    </DraftLogContext>
}

function IndependentPreview({ document, live, sourceNames, onClose, onPendingChange, onSaved }: SeparatePreviewProps & {
    onSaved: (workspace: StoredWorkspace) => void
}) {
    const session = useWorkspaceDraft(null, document, onSaved)
    const saved = session.previewSaved
    useReportPending(session.saving, onPendingChange)
    return (
        <Dialog open onOpenChange={(open) => { if (!open && !session.saving) onClose() }}>
            <DialogContent showCloseButton={!session.saving} className="max-h-[90dvh] grid-rows-[auto_minmax(0,1fr)_auto] sm:max-w-3xl">
                <DialogHeader>
                    <DialogTitle>新工作台 · {document.title}</DialogTitle>
                    <DialogDescription>这是独立预览，不会更改正在编辑的工作台。</DialogDescription>
                </DialogHeader>
                <div className="min-w-0 overflow-auto">
                    <WorkspacePreview
                        document={document}
                        live={live}
                        saved={null}
                        sourceNames={sourceNames}
                    />
                </div>
                <DialogFooter className="items-center">
                    {session.saveError && <span role="alert" className="text-label text-destructive">{session.saveError}</span>}
                    {saved && <span role="status" className="text-label">已另存为新工作台。</span>}
                    <Button variant="outline" disabled={session.saving} onClick={onClose}>返回原工作台</Button>
                    {!saved && (
                        <Button disabled={session.saving} onClick={session.saveDraft}>
                            {session.saving ? "正在保存…" : "另存为新工作台"}
                        </Button>
                    )}
                </DialogFooter>
            </DialogContent>
        </Dialog>
    )
}
