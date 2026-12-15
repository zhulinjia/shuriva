import { useState, type Ref } from "react"
import type { ExportPreparation } from "@shared/schemas/workflow"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"

export function ExportReview({ heading, preview, step, indices, offset, visible, limitError, onClose, onPrepare, onDownload }: {
    heading: Ref<HTMLHeadingElement>
    preview: ExportPreparation
    limitError?: boolean
    step: "review" | "updating" | "downloading"
    indices?: number[]
    offset: number
    visible?: readonly string[]
    onClose(): void
    onPrepare(columns: string[]): void
    onDownload(): void
}) {
    // Only the server can supply exportable fields. Rechecking a narrower projection must not lose the original choices.
    const [available] = useState(preview.columns)
    const [columns, setColumns] = useState(() => available.filter((name) => !visible || visible.includes(name)))
    const changed = limitError || !("confirmation" in preview) || preview.columns.length !== columns.length ||
        columns.some((name, index) => preview.columns[index] !== name)
    const busy = step !== "review"
    const label = step === "downloading" ? "正在下载…" : step === "updating" ? "正在核对…" : changed ? "核对所选字段" : "确认下载 CSV"
    const scope = indices
        ? `当前页选中的 ${preview.rowCount} 条（本页第 ${indices.map((i) => i + 1).join("、")} 行）`
        : `从第 ${offset + 1} 条开始，共 ${preview.rowCount} 条`
    return (
        <>
            <DialogHeader>
                <DialogTitle ref={heading} tabIndex={-1}>{indices ? "确认导出选中行" : "确认导出当前页"}</DialogTitle>
                <DialogDescription>已重新查询当前页，仅导出下列获准字段的原始值。确认后下载一次 CSV 文件。</DialogDescription>
            </DialogHeader>
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 wrap-anywhere [&>dt]:text-muted-foreground">
                <dt>数据源</dt>
                <dd>{preview.sourceName}<span className="block text-xs text-muted-foreground">{preview.sourceId}</span></dd>
                <dt>数据表</dt>
                <dd>{preview.table}</dd>
                <dt>导出字段</dt>
                <dd className="max-h-20 overflow-y-auto">{columns.join("、") || "请至少选择一个字段"}</dd>
                <dt>导出范围</dt>
                <dd className="max-h-20 overflow-y-auto">{scope}</dd>
                <dt>文件大小</dt>
                <dd aria-live="polite">{!changed && "byteCount" in preview ? `${preview.byteCount.toLocaleString()} 字节` : "核对后显示"}</dd>
            </dl>
            {(limitError || "reason" in preview) && (
                <p role={limitError ? "alert" : "status"} className="text-xs text-muted-foreground">
                    {limitError ? "所选字段仍超过 1 MiB，请减少字段后重新核对。" : "全部获准字段合计超过 1 MiB，请只选需要的字段。"}
                    也可以返回表格，选择更少的行。
                </p>
            )}
            <details className="min-w-0 rounded-md border p-2" open={changed || undefined}>
                <summary className="cursor-pointer text-xs">选择导出字段（{columns.length}/{available.length}）</summary>
                <div className="mt-2 grid max-h-40 grid-cols-1 gap-2 overflow-y-auto p-1 sm:grid-cols-2">
                    {available.map((name) => (
                        <label key={name} className="flex min-w-0 items-center gap-2 text-xs wrap-anywhere">
                            <Checkbox
                                disabled={busy}
                                checked={columns.includes(name)}
                                onCheckedChange={(checked) => setColumns((current) => available.filter(
                                    (item) => item === name ? checked : current.includes(item),
                                ))}
                            />
                            <span>{name}{visible && !visible.includes(name) ? "（表格已隐藏）" : ""}</span>
                        </label>
                    ))}
                </div>
            </details>
            <DialogFooter>
                <Button variant="outline" disabled={busy} onClick={onClose}>取消</Button>
                <Button disabled={busy || !columns.length} onClick={(event) => {
                    if (event.detail < 2) {
                        if (changed) onPrepare(columns)
                        else onDownload()
                    }
                }}>{label}</Button>
            </DialogFooter>
        </>
    )
}
