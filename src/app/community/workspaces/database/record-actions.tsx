import { useEffect, useRef, useState } from "react"
import type { DatabasePreview, DatabaseStatus, FormInput, RecordForm } from "@shared/schemas/database"
import type { WorkspaceQueryRow } from "@shared/schemas/workspace-results"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { NativeSelect } from "@/components/ui/native-select"
import { Textarea } from "@/components/ui/textarea"
import { recordKey } from "@/components/workspace-blocks/table/record-key"
import { databaseApi } from "@/services/api/database"
import { includesRows, type ActionPage } from "../runtime/action-page"
import { InsertReviewPanel, type Review } from "./insert-review"
import { Approval } from "./approval"

type Operation = FormInput["operation"]
type Draft = { pageId: string; submitted?: boolean; operation: Operation; rows: WorkspaceQueryRow[] }
type Field = RecordForm["fields"][number]
type Binding = Pick<FormInput, "workspace" | "componentId" | "datasourceId">
const labels = { insert: "新增记录", update: "编辑记录", delete: "删除记录" }

function FieldInput({ field, initial, batch, name }: { field: Field; initial?: unknown; batch: boolean; name: string }) {
    const [include, setInclude] = useState(!batch)
    const label = field.label ?? field.field
    const props = { name, required: include && field.required, disabled: !include, "aria-label": label, defaultValue: initial == null ? "" :
        field.input === "boolean" && (initial === 1 || initial === 0) ? String(Boolean(initial)) : String(initial) }
    return <div className="grid gap-1.5">
        <label className="flex items-center gap-2 wrap-anywhere">
            {batch && <input type="checkbox" checked={include} onChange={e => setInclude(e.target.checked)} />}
            {label}{field.required && " *"}
        </label>
        {field.input === "boolean" ? <NativeSelect {...props}>
            <option value="">请选择</option><option value="true">是</option><option value="false">否</option>
        </NativeSelect> : field.input === "textarea" ? <Textarea {...props} maxLength={4000} /> :
            <Input {...props} type={field.input ?? "text"} step={field.input === "number" ? "any" : undefined} maxLength={4000} />}
    </div>
}

function collect(fields: Field[], data: FormData, touched: Set<string>, initial?: WorkspaceQueryRow) {
    const values: FormInput["values"] = Object.create(null)
    fields.forEach(({ field, input, required }, index) => {
        // Date and single-line inputs can normalize an existing value before the user edits it.
        if (!touched.has(String(index)) && (initial || !required && !data.get(String(index)))) return
        const value = data.get(String(index))
        if (typeof value !== "string" || initial && value === String(initial[field] ?? "")) return
        if (input === "boolean" && initial && (initial[field] === 0 || initial[field] === 1) && value === String(Boolean(initial[field]))) return
        if (input === "number" && value && (!Number.isFinite(Number(value)) || Math.abs(Number(value)) > Number.MAX_SAFE_INTEGER)) {
            throw new Error("数值超出可安全处理的范围。")
        }
        values[field] = input === "boolean" ? value === "" ? null : value === "true" :
            input === "number" ? value === "" ? null : Number(value) : input === "date" && !value ? null : value
    })
    if (fields.length && !Object.keys(values).length) throw new Error("请先填写需要修改的字段。")
    return values
}

function RecordDialog({ draft, config, binding, ready, submitted, close }: {
    draft: Draft; config: RecordForm; binding: Binding; ready: boolean; submitted: () => void; close: () => void
}) {
    const { operation, rows } = draft
    const initial = operation === "update" && rows.length === 1 ? rows[0] : undefined
    const fields = operation === "delete" ? [] : config.fields.filter(item => operation === "insert" || item.field !== config.keyField)
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState("")
    const [review, setReview] = useState<Review>()
    const [notice, setNotice] = useState("")
    const [preview, setPreview] = useState<DatabasePreview>()
    const [state, setState] = useState<DatabaseStatus["state"]>()
    const touched = useRef(new Set<string>())
    const pending = useRef<DatabasePreview | undefined>(undefined)
    const active = useRef(true)
    useEffect(() => {
        active.current = true
        return () => {
            active.current = false
            if (pending.current) void databaseApi.cancel(pending.current).catch(() => {})
        }
    }, [])

    async function prepare(data: FormData) {
        if (!ready || busy || preview || review) return
        setNotice("")
        setBusy(true)
        setError("")
        try {
            const values = collect(fields, data, touched.current, initial)
            const keys = rows.map(row => recordKey(row, config.keyField)!)
            const result = await databaseApi.prepare({ ...binding, keys, operation, values })
            if ("review" in result) {
                if (active.current) setReview(result)
                return
            }
            if (!active.current) { await databaseApi.cancel(result); return }
            pending.current = result
            setPreview(result)
        } catch (err) {
            setError(err instanceof Error ? err.message : "无法预检，请核对字段和写入授权。")
        } finally { setBusy(false) }
    }
    async function dismiss() {
        if (busy) return
        if (pending.current) {
            setBusy(true)
            const ticket = pending.current
            const status = await databaseApi.cancel(ticket).catch(() => databaseApi.status(ticket.executionId)).catch(() => undefined)
            setBusy(false)
            if (!status || status.state === "pending") {
                setState("pending")
                setError("尚未确认取消，请重试。")
                return
            }
            pending.current = undefined
            if (status.state !== "cancelled" && status.state !== "expired") {
                setError("")
                setState(status.state)
                return
            }
        }
        close()
    }

    return <Dialog open onOpenChange={open => { if (!open) void dismiss() }}>
        <DialogContent showCloseButton={!busy} className="max-h-[90dvh] grid-cols-1 overflow-auto sm:max-w-xl">
            <DialogHeader><DialogTitle>{labels[operation]}</DialogTitle></DialogHeader>
            {!draft.submitted && <form hidden={!!preview || !!review} onChange={event => {
                const input = event.target
                if (input instanceof HTMLInputElement || input instanceof HTMLSelectElement || input instanceof HTMLTextAreaElement) {
                    touched.current.add(input.name)
                }
            }} onSubmit={event => { event.preventDefault(); void prepare(new FormData(event.currentTarget)) }}>
                <div className="grid gap-4">
                    {rows.length > 0 && <p>已选择 {rows.length} 条记录。{rows.length > 1 && operation === "update" && "勾选要统一修改的字段。"}</p>}
                    {fields.map((item, index) => <FieldInput field={item} key={item.field} name={String(index)}
                        initial={initial?.[item.field]} batch={rows.length > 1} />)}
                    <Button type="submit" disabled={!ready || busy}>预览修改</Button>
                </div>
            </form>}
            {notice && <p role="status" className="text-label">{notice}</p>}
            {review && <InsertReviewPanel pending={review} ready={ready} busy={busy} onBusy={setBusy}
                onClose={message => { setReview(undefined); setNotice(message ?? "") }} />}
            {preview && <Approval preview={preview} onBusy={setBusy} onCancel={dismiss} state={state} canConfirm={ready}
                onConfirm={() => {
                    pending.current = undefined
                    submitted()
                    setState("executing")
                }}
                setState={next => { pending.current = next === "pending" ? preview : undefined; setState(next) }} />}
            {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        </DialogContent>
    </Dialog>
}

export function RecordActions({ config, binding, page, selected, canPrefill }: {
    config: RecordForm; binding: Binding; page: ActionPage; canPrefill: boolean; selected: WorkspaceQueryRow[]
}) {
    const [draft, setDraft] = useState<Draft>()
    if (draft && !draft.submitted && !includesRows(page, draft.pageId, draft.rows, config.keyField)) setDraft(undefined)
    const valid = selected.length > 0 && selected.length <= 100 && selected.every(row => recordKey(row, config.keyField) !== undefined)
    const blockedPrefill = selected.length === 1 && !canPrefill
    return <>
        {config.operations.map(operation => <Button size="sm" variant="outline" key={operation} disabled={!page?.ready || operation !== "insert" && !valid || operation === "update" && blockedPrefill}
            onClick={() => page?.ready && setDraft({ pageId: page.id, operation, rows: operation === "insert" ? [] : selected })}>{labels[operation]}</Button>)}
        {blockedPrefill && valid && config.operations.includes("update") &&
            <span className="text-caption text-muted-foreground">编辑前请显示表单原始字段并移除对应替换规则或脚本。</span>}
        {draft && <RecordDialog config={config} draft={draft} binding={binding} ready={!!page?.ready}
            submitted={() => setDraft({ ...draft, rows: [], submitted: true })} close={() => setDraft(undefined)} />}
    </>
}
