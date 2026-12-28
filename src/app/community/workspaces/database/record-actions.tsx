import { useEffect, useRef, useState, type ReactNode } from "react"
import type { DatabasePreview, DatabaseStatus, FormInput, RecordForm } from "@shared/schemas/database"
import type { WorkspaceQueryRow } from "@shared/schemas/workspace-results"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { NativeSelect } from "@/components/ui/native-select"
import { Textarea } from "@/components/ui/textarea"
import { recordKey } from "@/components/workspace-blocks/table/record-key"
import { useBlockStatus } from "@/components/workspace-blocks/shared/block-status"
import { WorkspaceSource } from "@/components/workspace-blocks/shared/query-content"
import { databaseApi } from "@/services/api/database"
import { includesRows, type ActionPage } from "../runtime/action-page"
import { InsertReviewPanel, type Review } from "./insert-review"
import { Approval } from "./approval"

type Operation = FormInput["operation"]
type Draft = { pageId: string; submitted?: boolean; operation: Operation; rows: WorkspaceQueryRow[] }
type Field = RecordForm["fields"][number]
type Binding = Pick<FormInput, "workspace" | "componentId" | "datasourceId">
const labels = { insert: "新增记录", update: "编辑记录", delete: "删除记录" }

export function FieldInput({ field, initial, batch, name }: { field: Field; initial?: unknown; batch: boolean; name: string }) {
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

type RecordDialogProps = {
    draft: Omit<Draft, "pageId">; config: RecordForm; binding: Binding; ready: boolean; submitted: () => void; close: () => void
    edits?: { values: Record<string, string>; update: (name: string, value: string) => void }
    title?: string
}

function useRecordSession() {
    const pending = useRef<DatabasePreview | undefined>(undefined)
    const active = useRef(true)
    useEffect(() => {
        active.current = true
        return () => {
            active.current = false
            if (pending.current) void databaseApi.cancel(pending.current).catch(() => {})
        }
    }, [])
    return {
        isActive: () => active.current,
        pending: () => pending.current,
        setPending: (ticket?: DatabasePreview) => { pending.current = ticket },
    }
}

function useRecordPreview({ draft, config, binding, ready, submitted, close, edits }: RecordDialogProps) {
    const { operation, rows } = draft
    const initial = operation === "update" && rows.length === 1 ? rows[0] : undefined
    const fields = operation === "delete" ? [] : config.fields.filter(item => operation === "insert" || item.field !== config.keyField)
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState("")
    const [review, setReview] = useState<Review>()
    const [notice, setNotice] = useState("")
    const [preview, setPreview] = useState<DatabasePreview>()
    const [state, setState] = useState<DatabaseStatus["state"]>()
    const touched = useRef(new Set(Object.keys(edits?.values ?? {})))
    const { pending, isActive, setPending } = useRecordSession()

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
                if (isActive()) setReview(result)
                return
            }
            if (!isActive()) { await databaseApi.cancel(result); return }
            setPending(result)
            setPreview(result)
        } catch (err) {
            setError(err instanceof Error ? err.message : "无法预检，请核对字段和写入授权。")
        } finally { setBusy(false) }
    }
    async function dismiss() {
        if (busy) return
        const ticket = pending()
        if (ticket) {
            setBusy(true)
            const status = await databaseApi.cancel(ticket).catch(() => databaseApi.status(ticket.executionId)).catch(() => undefined)
            setBusy(false)
            if (!status || status.state === "pending") {
                setState("pending")
                setError("尚未确认取消，请重试。")
                return
            }
            setPending()
            if (status.state !== "cancelled" && status.state !== "expired") {
                setError("")
                setState(status.state)
                return
            }
        }
        if (config.standalone === "form" && !draft.submitted) {
            setReview(undefined)
            setPreview(undefined)
            setState(undefined)
            setError("")
        } else close()
    }

    function confirm() {
        setPending()
        submitted()
        setState("executing")
    }

    function updateStatus(next: DatabaseStatus["state"]) {
        setPending(next === "pending" ? preview : undefined)
        setState(next)
    }

    return { initial, fields, busy, setBusy, error, review, setReview, notice, setNotice,
        preview, state, touched, prepare, dismiss, confirm, updateStatus }
}

function RecordEditor(props: RecordDialogProps) {
    const { draft, ready } = props
    const { operation, rows } = draft
    const { initial, fields, busy, setBusy, error, review, setReview, notice, setNotice,
        preview, state, touched, prepare, dismiss, confirm, updateStatus } = useRecordPreview(props)
    const inline = props.config.standalone === "form"
    const standalone = !!props.config.standalone
    const fieldsForm = !draft.submitted && <form hidden={!inline && (!!preview || !!review)} onChange={event => {
        const input = event.target
        if (input instanceof HTMLInputElement || input instanceof HTMLSelectElement || input instanceof HTMLTextAreaElement) {
            touched.current.add(input.name)
            props.edits?.update(input.name, input.value)
        }
    }} onSubmit={event => { event.preventDefault(); void prepare(new FormData(event.currentTarget)) }}>
        <fieldset className="grid min-w-0 gap-4" disabled={!ready || busy || !!preview || !!review}>
            {rows.length > 0 && <p>已选择 {rows.length} 条记录。{rows.length > 1 && operation === "update" && "勾选要统一修改的字段。"}</p>}
            <div className={inline ? "grid min-w-0 grid-cols-[repeat(auto-fit,minmax(min(100%,16rem),1fr))] gap-4" : "grid min-w-0 gap-4"}>
                {fields.map((item, index) => <FieldInput field={item} key={item.field} name={String(index)}
                    initial={props.edits?.values[String(index)] ?? initial?.[item.field]} batch={rows.length > 1} />)}
            </div>
            <Button type="submit" className={inline ? "justify-self-end" : undefined}>{standalone ? "预览新增" : "预览修改"}</Button>
            {notice && <p role="status" className="text-label">{notice}</p>}
            {error && !preview && <p role="alert" className="text-sm text-destructive">{error}</p>}
        </fieldset>
    </form>
    return <>
        {inline && fieldsForm}
        <Dialog open={!inline || !!review || !!preview} onOpenChange={open => { if (!open) void dismiss() }}>
        <DialogContent showCloseButton={!busy} className="max-h-[90dvh] grid-cols-1 overflow-auto sm:max-w-xl">
            <DialogHeader><DialogTitle className="pr-6 wrap-anywhere">{props.title ?? labels[operation]}</DialogTitle></DialogHeader>
            {!inline && fieldsForm}
            {review && <InsertReviewPanel pending={review} ready={ready} busy={busy} onBusy={setBusy}
                onClose={message => { setReview(undefined); setNotice(message ?? "") }} />}
            {preview && <Approval preview={preview} onBusy={setBusy} onCancel={dismiss} state={state} canConfirm={ready}
                onConfirm={confirm} setState={updateStatus} />}
            {error && preview && <p role="alert" className="text-sm text-destructive">{error}</p>}
        </DialogContent>
        </Dialog>
    </>
}

export function RecordActions({ config, binding, page, selected, canPrefill, fullPage, allowRowEdit, children }: {
    config: RecordForm; binding: Binding; page: ActionPage; canPrefill: boolean; selected: WorkspaceQueryRow[]
    fullPage: boolean; allowRowEdit: boolean
    children: (toolbar: ReactNode, editRow?: (row: WorkspaceQueryRow) => ReactNode) => ReactNode
}) {
    const [draft, setDraft] = useState<Draft & { workspace: Binding["workspace"] }>()
    const { workspace } = binding
    if (draft && (draft.workspace.id !== workspace.id || draft.workspace.revision !== workspace.revision ||
        !draft.submitted && (!includesRows(page, draft.pageId, draft.rows, config.keyField) ||
            draft.operation === "update" && draft.rows.length === 1 && !canPrefill))) setDraft(undefined)

    // Only the toolbar reads the selection. Row and card triggers always capture one explicit record.
    function open(operation: Operation, rows: WorkspaceQueryRow[]) {
        if (page?.ready && !draft) setDraft({ workspace, pageId: page.id, operation, rows })
    }
    const toolbarOperations = config.operations.filter(op => op === "insert" || fullPage && (op !== "update" || config.updateEntry !== "row"))
    const showRowEdit = allowRowEdit && (config.updateEntry === "row" || config.updateEntry === "both")
    const valid = selected.length > 0 && selected.length <= 100 && selected.every(row => recordKey(row, config.keyField) !== undefined)
    const blockedPrefill = selected.length === 1 && !canPrefill
    const toolbar = <>
        {toolbarOperations.map(operation => <Button size="sm" variant="outline" key={operation} disabled={!page?.ready || operation !== "insert" && !valid || operation === "update" && blockedPrefill}
            onClick={() => open(operation, operation === "insert" ? [] : selected)}>{labels[operation]}</Button>)}
        {(!canPrefill && showRowEdit || blockedPrefill && valid && toolbarOperations.includes("update")) &&
            <span className="text-caption text-muted-foreground">编辑前请显示表单原始字段并移除对应替换规则或脚本。</span>}
        {!allowRowEdit && config.updateEntry === "row" &&
            <span className="text-caption text-muted-foreground">请切换为表格后逐条编辑。</span>}
    </>
    function editRow(row: WorkspaceQueryRow) {
        if (recordKey(row, config.keyField) === undefined) return <span>记录标识不可用</span>
        return <Button type="button" size="sm" variant="outline" aria-haspopup="dialog" aria-label="编辑此条记录"
            disabled={!page?.ready || !canPrefill} onClick={() => open("update", [row])}>编辑</Button>
    }
    return <>
        {children(toolbar, showRowEdit ? editRow : undefined)}
        {draft && <RecordEditor config={config} draft={draft} binding={binding} ready={!!page?.ready}
            submitted={() => setDraft({ ...draft, rows: [], submitted: true })} close={() => setDraft(undefined)} />}
    </>
}

export function StandaloneRecord({ config, binding, title, source, ready }: {
    config: RecordForm; binding?: Binding; title: string; source?: string; ready: boolean
}) {
    useBlockStatus("ready")
    const [opened, setOpened] = useState(false)
    // Input belongs to the form target. Tickets and review state belong to one saved revision.
    const [values, setValues] = useState<Record<string, string>>({})
    const [submittedRevision, setSubmittedRevision] = useState<number>()
    const [session, setSession] = useState(0)
    const inline = config.standalone === "form"
    function update(name: string, value: string) {
        setValues(current => ({ ...current, [name]: value }))
    }
    function close() {
        setOpened(false)
        setValues({})
        setSubmittedRevision(undefined)
        setSession(current => current + 1)
    }
    return <section aria-label={title} className="grid min-w-0 content-start gap-3 rounded-lg border bg-card p-4 text-sm">
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
            {inline || !binding ? <h2 className="font-medium wrap-anywhere">{title}</h2> :
                <Button type="button" disabled={!ready} className="h-auto max-w-full whitespace-normal wrap-anywhere"
                    onClick={() => setOpened(true)}>{title}</Button>}
            <WorkspaceSource source={source} />
        </div>
        {!binding ? <p className="text-xs text-muted-foreground">
            {inline ? "新增表单" : "新增按钮"} · 仅在已保存的工作台中可用
        </p> : (inline || opened) && <RecordEditor key={`${session}:${binding.workspace.revision}`}
            draft={{ operation: "insert", rows: [], submitted: submittedRevision === binding.workspace.revision }}
            title={title} config={config} binding={binding} edits={{ values, update }} ready={ready}
            submitted={() => { setValues({}); setSubmittedRevision(binding.workspace.revision) }} close={close} />}
    </section>
}
