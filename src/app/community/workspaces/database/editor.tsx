import { useState } from "react"
import type { Host } from "./host"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { NativeSelect } from "@/components/ui/native-select"
import { createClientId } from "@/lib/client-id"
import type { AssistantBlock } from "@shared/schemas/assistant-turn"
import type { SavedStatement } from "@shared/schemas/database"
import { workspaceDocumentSchema } from "@shared/schemas/workspace"
import { SQL_TEXT_LIMIT } from "@shared/schemas/workspace-query"
import { useSqlPreview } from "./use-sql-preview"
import { GrantPanel } from "./access"
import { InsertReviewPanel } from "./insert-review"
import { Approval, Rows } from "./approval"

type Proposal = Extract<AssistantBlock, { kind: "sql" }>

type Draft = { key: string; title: string; datasourceId: string; sql: string; parameters?: Proposal["parameters"] }

function statements(document?: Host["document"]): Draft[] {
    if (!document) return []
    return [
        ...document.queries.flatMap(q => !q.api ? [{
            key: "q/" + q.id, datasourceId: q.datasourceId, sql: q.sql, parameters: q.parameters,
            title: document.components.find(c => c.type !== "placeholder" && c.queryId === q.id)?.title ?? q.table,
        }] : []),
        ...(document.sqlActions ?? []).map(a => ({ ...a, key: "a/" + a.id })),
    ]
}

type EditorProps = { host: Host; proposal?: Proposal; close: () => void }

function useStatementDraft({ host, proposal, close }: EditorProps) {
    const doc = host.document
    const saved = statements(doc)
    const blank = { key: "", title: "", datasourceId: host.selected ?? host.sources.keys().next().value ?? "", sql: "" }
    const [draft, setDraft] = useState<Draft>(proposal ?
        { ...blank, datasourceId: proposal.sourceId, sql: proposal.sql, parameters: proposal.parameters, title: proposal.table } : blank)
    const { key, title, datasourceId, sql } = draft
    const action = key.startsWith("a/")
    const id = key.slice(2)
    const prior = key.startsWith("q/") && doc?.queries.find(q => q.id === id)
    const canSave = doc?.queries.some(q => q.datasourceId === datasourceId)
    const result = useSqlPreview(host, draft, prior, close)
    const { preview, setError, clear } = result

    function change(next: Draft) {
        clear()
        setDraft(next)
    }

    function apply(data: unknown) {
        const parsed = workspaceDocumentSchema.safeParse(data)
        if (!parsed.success) { setError("输出字段与当前组件不兼容或已达到数量上限。可新增独立查询。"); return }
        host.apply(parsed.data)
        close()
    }
    function saveAction(remove = false) {
        if (!doc || !title.trim() || !canSave) return
        const actions = (doc.sqlActions ?? []).filter(a => !action || a.id !== id)
        if (!remove) actions.push({ id: action ? id : createClientId(), title, datasourceId, sql } satisfies SavedStatement)
        apply({ ...doc, sqlActions: actions.length ? actions : undefined })
    }
    function applyQuery() {
        if (!preview) return
        const { query } = preview
        const name = title.trim() || query.table
        if (prior && doc) {
            const first = doc.components.find(c => c.type !== "placeholder" && c.queryId === id)
            apply({ ...doc, queries: doc.queries.map(q => q === prior ? query : q),
                components: doc.components.map(c => c === first ? { ...c, title: name } : c) })
            return
        }
        const base = doc ?? { version: 3, title: name, queries: [], components: [] }
        const componentId = createClientId()
        const layout = doc?.layout
        apply({ ...base, queries: [...base.queries, query],
            ...(layout && { layout: { ...layout, children: [...layout.children, { type: "component", componentId }] } }),
            components: [
            ...base.components, { id: componentId, type: "table", queryId: query.id, title: name },
        ] })
    }
    return { blank, saved, draft, setDraft, action, prior, canSave, change, applyQuery, saveAction, result }
}

export default function Editor(props: EditorProps) {
    const { host, proposal } = props
    const doc = host.document
    const { blank, saved, draft, setDraft, action, prior, canSave, change, applyQuery, saveAction, result } = useStatementDraft(props)
    const { key, title, datasourceId, sql } = draft
    const { notice, busy, setBusy, approval, state, setState, dismiss, review, closeReview,
        summary, preview, permissions, closePermissions, error, available, run } = result

    return <Dialog open onOpenChange={open => { if (!open) dismiss() }}>
        <DialogContent className="max-h-[90dvh] grid-rows-[auto_minmax(0,1fr)] overflow-hidden sm:max-w-3xl" showCloseButton={!busy}>
            <DialogHeader className="pr-6">
                <DialogTitle>{approval ? "确认数据库写入" : "SQL 编辑器"}</DialogTitle>
                <DialogDescription>{approval ? "核对下方记录与 SQL 后再确认。" : "查询可添加到工作台。写入需先预检，每次单独确认。"}</DialogDescription>
            </DialogHeader>
            <div className="grid min-w-0 content-start gap-3 overflow-y-auto p-1">
                {notice && <p role="status" className="text-label">{notice}</p>}
                {review ? <InsertReviewPanel pending={review} busy={busy} onBusy={setBusy}
                    onClose={closeReview} /> : approval ? <Approval preview={approval} sourceLabel={host.sources.get(approval.datasourceId)} sql={sql} onBusy={setBusy} state={state}
                    onConfirm={() => setState("executing")} setState={setState} onCancel={() => dismiss(false)} /> : <>
                    <fieldset className="grid min-w-0 gap-3" disabled={busy || permissions}>
                        <div className="grid min-w-0 items-end gap-2 sm:grid-cols-2">
                            <label className="grid min-w-0 gap-1 text-label">数据源
                                <NativeSelect className="w-full min-w-0" value={datasourceId} disabled={!!key || !!proposal}
                                    onChange={e => change({ ...draft, datasourceId: e.target.value, parameters: undefined })}>
                                    {[...host.sources].map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                                </NativeSelect>
                            </label>
                            {!!saved.length && !proposal && <label className="grid min-w-0 gap-1 text-label">查询与操作模板
                                <NativeSelect className="w-full min-w-0" value={key} onChange={e => change(saved.find(item => item.key === e.target.value) ?? blank)}>
                                    <option value="">新建 SQL</option>
                                    {saved.map(item => <option key={item.key} value={item.key}>{item.key.startsWith("a/") ? "操作" : "查询"} · {item.title}</option>)}
                                </NativeSelect>
                            </label>}
                        </div>
                        <Textarea className="min-h-32 max-h-56 font-mono text-sm" aria-label="SQL 语句" maxLength={SQL_TEXT_LIMIT}
                            placeholder="输入单条 SQL，列出要查询的字段…" spellCheck={false} value={sql}
                            onChange={e => change({ ...draft, sql: e.target.value })} />
                        {draft.parameters && <pre className="max-h-32 overflow-auto whitespace-pre-wrap wrap-anywhere text-xs">{JSON.stringify(draft.parameters, null, 2)}</pre>}
                        <div className="flex flex-wrap items-center justify-end gap-2">
                            {action && <Button variant="ghost" className="mr-auto text-destructive" onClick={() => saveAction(true)}>移除模板</Button>}
                            {summary?.kind === "mutation" && <Button variant="ghost" onClick={() => run("permissions")}>表权限</Button>}
                            <Button variant="outline" disabled={!available} onClick={() => run("inspect")}>检查 SQL</Button>
                            <Button disabled={!available} onClick={() => run("preview")}>{busy ? "处理中…" : "预览结果或影响"}</Button>
                        </div>
                    </fieldset>
                    {error && <p role="alert" className="text-label text-destructive">{error}</p>}
                    {summary && !permissions && <p role="status" className="text-label text-muted-foreground wrap-anywhere">
                        {summary.kind === "query" ? `输出 ${summary.fields.length} 列 · ${summary.fields.map(f => f.name).join("、")}`
                            : `${summary.operation.toUpperCase()} · ${summary.table} · 尚未执行。模板只保存 SQL，不保存执行授权。`}
                    </p>}
                    {permissions && summary && <GrantPanel datasourceId={datasourceId} table={summary.table}
                        onClose={closePermissions} />}
                    {preview && <><p className="text-label">查询预览 · 最多 10 条</p><Rows rows={preview.rows} names={preview.query.fields} /></>}
                    {!permissions && (preview || (summary?.kind === "mutation" && canSave && !prior)) &&
                        <div className="flex flex-wrap items-end justify-end gap-2 border-t pt-3">
                            <label className="grid min-w-36 flex-1 gap-1 text-label">{preview ? "组件标题" : "操作名称"}
                                <Input maxLength={80} placeholder={preview?.query.table ?? "例如：更新处理状态"}
                                    value={title} onChange={e => setDraft({ ...draft, title: e.target.value })} />
                            </label>
                            {preview ? <Button disabled={!available} onClick={applyQuery}>{prior ? "应用查询修改" : doc ? "添加到工作台" : "创建工作台"}</Button>
                                : <Button variant="outline" disabled={!title.trim() || !available} onClick={() => saveAction()}>保存操作模板</Button>}
                        </div>}
                </>}
            </div>
        </DialogContent>
    </Dialog>
}
