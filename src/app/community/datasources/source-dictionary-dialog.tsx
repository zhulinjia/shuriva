import { useEffect, useState } from "react"
import { useQueryClient } from "@tanstack/react-query"
import { dictionaryMappingSchema, type DictionaryRequest, type SourceDictionary } from "@shared/schemas/source-dictionary"
import { tableToneLabels, tableTones, type TableTone } from "@shared/schemas/workspace-blocks/table-format"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { NativeSelect } from "@/components/ui/native-select"
import { toneClasses } from "@/components/workspace-blocks/table/cells/conditions"
import { sourceDictionary } from "@/services/api/datasources"
import { ApiError, apiErrorMessage } from "@/services/api/http"
import { notifySourceChange, schemaQueryKey } from "../queries"

type Props = Omit<DictionaryRequest, "change"> & { id: string; onClose: () => void }
type Change = Omit<NonNullable<DictionaryRequest["change"]>, "binding" | "revision">
type Entry = SourceDictionary["entries"][number]

// Raw values only live in this open dialog. Neither the schema cache nor the
// cross-tab notification contains dictionary entries.
function useDictionary({ id, table, field, metadataRevision, fileRevision }: Props) {
    const client = useQueryClient()
    const [data, setData] = useState<SourceDictionary>()
    const [message, setMessage] = useState("")
    const [pending, setPending] = useState(false)
    const [attempt, retry] = useState(0)
    useEffect(() => {
        const controller = new AbortController()
        const { signal } = controller
        sourceDictionary(id, { table, field, metadataRevision, fileRevision }, signal)
            .then(result => { if (!signal.aborted) setData(result) })
            .catch(error => { if (!signal.aborted) setMessage(apiErrorMessage(error, "无法读取取值显示，请重试。")) })
        return () => controller.abort()
    }, [id, table, field, metadataRevision, fileRevision, attempt])
    async function save(update: Change) {
        if (!data || pending) return
        setMessage("")
        setPending(true)
        try {
            const change = { ...update, revision: data.revision, binding: data.binding }
            const result = await sourceDictionary(id, { table, field, metadataRevision, fileRevision, change })
            setData(result)
            notifySourceChange(client, id, "descriptions")
        } catch (error) {
            if (error instanceof ApiError && [403, 404, 409].includes(error.status)) setData(undefined)
            setMessage(apiErrorMessage(error, "未能保存取值显示，请重试。"))
        } finally {
            setPending(false)
            void client.invalidateQueries({ queryKey: schemaQueryKey(id) })
        }
    }
    return { data, pending, message, save, reload() { setMessage(""); retry(attempt + 1) } }
}

type EditProps = { entry: Entry; save: (change: Change) => void; cancel: () => void }
function EditValue({ entry, save, cancel }: EditProps) {
    const { value } = entry
    const [label, setLabel] = useState(entry.label)
    const [color, setColor] = useState<TableTone | "">(entry.color ?? "")
    const renamed = label.trim() !== entry.label
    const recolored = color !== (entry.color ?? "")
    const valid = dictionaryMappingSchema.shape.label.safeParse(label).success
    return <form className="grid gap-2 py-3" onSubmit={event => {
        event.preventDefault()
        if (valid && (renamed || recolored)) {
            save({ action: "edit", value, ...(renamed && { label: label.trim() }), ...(recolored && { color: color || null }) })
        }
    }}>
        <span className="font-mono text-label wrap-anywhere">{String(value)}</span>
        <div className="flex items-center gap-2">
            <Input aria-label="显示名称" className="min-w-0 flex-1" maxLength={100} value={label}
                aria-invalid={!valid} onChange={event => setLabel(event.target.value)} />
            <NativeSelect aria-label="显示颜色" className="shrink-0" value={color}
                onChange={event => setColor(event.target.value as TableTone | "")}>
                <option value="">无颜色</option>
                {tableTones.map(tone => <option key={tone} value={tone}>{tableToneLabels[tone]}</option>)}
            </NativeSelect>
        </div>
        {!valid && <p role="alert" className="text-xs text-destructive">请填写非空的单行名称。</p>}
        <div className="flex flex-wrap items-center gap-1">
            <Button size="xs" type="button" variant="ghost" className="text-destructive"
                onClick={() => save({ action: "remove", value })}>移除映射</Button>
            {(entry.manualLabel || entry.manualColor) && <Button type="button" size="xs" variant="ghost"
                onClick={() => save({ action: "reset", value })}>恢复 AI 自动管理</Button>}
            <Button type="button" variant="outline" size="sm" className="ml-auto" onClick={cancel}>取消</Button>
            <Button size="sm" type="submit" disabled={!valid || (!renamed && !recolored)}>保存</Button>
        </div>
    </form>
}

function Entries({ data, save }: { data: SourceDictionary; save: EditProps["save"] }) {
    const [editing, edit] = useState<Entry>()
    return <>
        <div className="divide-y">
            {data.entries.map(entry => editing === entry
                ? <EditValue key={String(entry.value)} entry={entry} save={save} cancel={() => edit(undefined)} />
                : <div key={String(entry.value)} className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)_auto] items-center gap-2 py-2">
                    <span className="font-mono text-label wrap-anywhere">{String(entry.value)}</span>
                    <div className="flex flex-wrap items-center gap-1.5">
                        <span className={"wrap-anywhere rounded " + (entry.color ? "px-1.5 py-0.5 " + toneClasses[entry.color] : "")}>
                            {entry.label}{entry.color && <span className="sr-only"> {tableToneLabels[entry.color]}</span>}
                        </span>
                        {(entry.manualLabel || entry.manualColor) && <span className="text-xs text-muted-foreground">手动</span>}
                    </div>
                    <Button size="xs" variant="ghost" aria-label={"修改 " + entry.value} disabled={!!editing || data.disabled}
                        onClick={() => edit(entry)}>修改</Button>
                </div>)}
        </div>
        {!!data.removed.length && <details className="border-t py-2 text-label">
            <summary className="cursor-pointer text-muted-foreground">已移除 {data.removed.length} 项</summary>
            {data.removed.map(value => <div key={String(value)} className="mt-2 flex items-center justify-between gap-2">
                <span className="font-mono wrap-anywhere">{String(value)}</span>
                <Button size="xs" variant="outline" className="shrink-0" disabled={!!editing || data.disabled}
                    onClick={() => save({ action: "reset", value })}>恢复 AI 自动管理</Button>
            </div>)}
        </details>}
        <Button variant="link" className="px-0 text-label" disabled={!!editing}
            onClick={() => save({ action: data.disabled ? "enable" : "disable" })}>
            {data.disabled ? "启用此字段的取值显示" : "关闭此字段的取值显示"}
        </Button>
    </>
}

export function SourceDictionaryDialog(props: Props) {
    const { data, pending, message, save, reload } = useDictionary(props)
    return <Dialog open onOpenChange={open => { if (!open && !pending) props.onClose() }}>
        <DialogContent className="max-h-[90dvh] grid-rows-[auto_minmax(0,1fr)_auto] sm:max-w-lg" showCloseButton={false}>
            <DialogHeader className="min-w-0">
                <DialogTitle className="leading-snug wrap-anywhere">{props.field} · 取值显示</DialogTitle>
                <DialogDescription>
                    {data?.disabled ? "此字段已关闭自动补全，工作台将使用原值。" : "AI 自动补全新取值，保留你修改的名称、颜色和已移除的项。"}
                    已保存的工作台保持不变。
                </DialogDescription>
            </DialogHeader>
            <fieldset className="min-w-0 overflow-y-auto overscroll-contain px-1" disabled={pending}>
                {data ? <Entries key={data.revision} data={data} save={save} /> : !message && <p role="status">正在读取…</p>}
            </fieldset>
            <DialogFooter className="flex-row flex-wrap items-center">
                {message && <p role="alert" className="min-w-0 flex-1 text-xs wrap-anywhere text-destructive">{message}</p>}
                {message && !data && <Button size="sm" variant="outline" onClick={reload}>重新读取</Button>}
                <Button className="ml-auto" size="sm" disabled={pending} onClick={props.onClose}>{pending ? "保存中…" : "关闭"}</Button>
            </DialogFooter>
        </DialogContent>
    </Dialog>
}
