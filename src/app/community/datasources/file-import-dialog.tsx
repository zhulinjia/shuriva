import type { PublicDatasource } from "@shared/schemas/datasource"
import type { ImportTablePreview } from "@shared/schemas/file-import"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { NativeSelect } from "@/components/ui/native-select"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { useReportPending } from "../use-report-dirty"
import { useFileImport, type ExistingSource, type ImportTableChoice } from "./use-file-import"

type Props = {
    existing: ExistingSource
    onClose: () => void
    onImported: (source: PublicDatasource, tableCount: number) => void
    onPendingChange: (pending: boolean) => void
}

const typeLabels = { unknown: "类型待首个非空值确定", date: "日期", datetime: "日期时间", text: "", integer: "", number: "" }

function TableSample({ preview }: { preview: ImportTablePreview }) {
    return (
        <Table aria-label={`${preview.table} 数据预览`} className="text-xs">
            <TableHeader>
                <TableRow>
                    {preview.columns.map((column, index) => {
                        const type = preview.columnTypes?.[index]
                        return <TableHead key={column}>
                            {column}
                            {type && typeLabels[type] && (
                                <span className="ml-2 font-normal text-muted-foreground">{typeLabels[type]}</span>
                            )}
                        </TableHead>
                    })}
                </TableRow>
            </TableHeader>
            <TableBody>
                {preview.rows.map((row, index) => (
                    <TableRow key={index}>
                        {row.map((value, position) => (
                            <TableCell key={position} className="max-w-64 truncate">
                                {value ?? "—"}
                            </TableCell>
                        ))}
                    </TableRow>
                ))}
            </TableBody>
        </Table>
    )
}

type ImportTableProps = {
    item: ImportTablePreview
    filename: string
    target?: ExistingSource
    choice: ImportTableChoice
    expanded: boolean
    onToggle: () => void
    onChange: (change: Partial<ImportTableChoice>) => void
}

function ImportDestination({ item, target, choice, onChange }: Pick<ImportTableProps, "item" | "target" | "choice" | "onChange">) {
    return (
        <div className="grid gap-2 sm:grid-cols-2">
            {target && (
                <label className="grid gap-1.5 text-xs">
                    导入方式
                    <NativeSelect
                        className="w-full"
                        value={choice.mode}
                        onChange={(event) => {
                            const mode = event.target.value === "replace" ? "replace" : "add"
                            const table =
                                mode === "replace" ? (target.tableNames.find((name) => name === item.table) ?? "") : item.table
                            onChange({ mode, table })
                        }}
                    >
                        <option value="add">新增表</option>
                        <option value="replace">替换已有表</option>
                    </NativeSelect>
                </label>
            )}
            <label className="grid gap-1.5 text-xs">
                目标表名
                {choice.mode === "replace" && target ? (
                    <NativeSelect
                        className="w-full"
                        value={choice.table}
                        onChange={(event) => onChange({ table: event.target.value })}
                    >
                        <option value="">请选择要替换的表</option>
                        {target.tableNames.map((table) => (
                            <option key={table}>{table}</option>
                        ))}
                    </NativeSelect>
                ) : (
                    <Input value={choice.table} onChange={(event) => onChange({ table: event.target.value })} />
                )}
            </label>
            {choice.mode === "replace" && (
                <p className="text-xs text-muted-foreground sm:col-span-2">
                    确认导入后，目标表的全部记录将更新为本次文件中的数据。
                </p>
            )}
        </div>
    )
}

function ImportTable({
    item,
    filename,
    target,
    choice,
    expanded,
    onToggle,
    onChange,
}: ImportTableProps) {
    const title = /\.xlsx$/i.test(filename) ? `${filename} · ${item.sheet}` : filename
    return (
        <section className="min-w-0 space-y-3 rounded-lg border p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
                <label className="flex min-w-0 items-center gap-2">
                    <input
                        type="checkbox"
                        checked={choice.selected}
                        aria-label={`导入 ${title}`}
                        onChange={(event) => onChange({ selected: event.target.checked })}
                    />
                    <span className="min-w-0 break-all font-medium">{title}</span>
                </label>
                <Button type="button" size="sm" variant="ghost" aria-expanded={expanded} onClick={onToggle}>
                    {expanded ? "收起预览" : "预览数据"}
                </Button>
            </div>
            <p className="text-xs text-muted-foreground">
                {item.rowCount} 行 · {item.columns.length} 列
            </p>
            {expanded && <TableSample preview={item} />}
            {choice.selected && <ImportDestination item={item} target={target} choice={choice} onChange={onChange} />}
        </section>
    )
}

type ImportState = ReturnType<typeof useFileImport>

export function FileImportFields({ state }: { state: ImportState }) {
    const { target, files, preview, choices, sampleIndex, setSampleIndex, busy, readPreview, changeChoice } = state
    return (
        <>
            <label className="grid min-w-0 gap-1.5 text-sm">
                选择文件
                <Input
                    type="file"
                    className="truncate file:mr-3 file:font-medium file:text-primary"
                    multiple
                    accept=".csv,.xlsx"
                    onChange={(event) => void readPreview(Array.from(event.target.files ?? []))}
                />
            </label>
            {files.some((file) => /\.xlsx$/i.test(file.name)) && (
                <p className="text-xs text-muted-foreground">
                    Excel 按单元格实际值导入。需要保留 001 这样的编号时，请在原表中将编号存为文本。
                </p>
            )}
            {busy === "preview" && (
                <p role="status" className="text-sm text-muted-foreground">
                    正在读取文件预览…
                </p>
            )}
            {preview?.warnings?.map((warning, index) => (
                <p key={index} role="status" className="text-xs text-muted-foreground">
                    {warning}
                </p>
            ))}
            {preview?.tables.map((item, index) => (
                <ImportTable
                    key={`${item.fileIndex}-${item.sheet}`}
                    item={item}
                    filename={preview.files[item.fileIndex].name}
                    target={target}
                    choice={choices[index]}
                    expanded={sampleIndex === index}
                    onToggle={() => setSampleIndex(sampleIndex === index ? null : index)}
                    onChange={(change) => changeChoice(index, change)}
                />
            ))}
        </>
    )
}

export function FileImportDialog({ existing, onClose, onImported, onPendingChange }: Props) {
    const state = useFileImport(existing, onImported)
    const { busy, error, conflict, refreshTarget, submit } = state
    useReportPending(busy === "import", onPendingChange)

    return (
        <Dialog
            open
            onOpenChange={(open) => {
                if (!open && !busy) onClose()
            }}
        >
            <DialogContent className="max-h-[88svh] grid-rows-[auto_minmax(0,1fr)_auto] sm:max-w-2xl" showCloseButton={!busy}>
                <DialogHeader className="pr-7">
                    <DialogTitle>导入到「{existing.name}」</DialogTitle>
                    <DialogDescription>
                        文件将保存到当前 Shuriva 实例。支持 UTF-8 CSV 和 Excel（.xlsx），每批最多 8 个文件，共 8 MiB。
                    </DialogDescription>
                </DialogHeader>
                <fieldset disabled={!!busy} className="min-w-0 space-y-4 overflow-y-auto px-1 py-1">
                    <FileImportFields state={state} />
                </fieldset>
                <div className="min-w-0 space-y-3">
                    {error && (
                        <p role="alert" className="break-words text-sm text-destructive">
                            {error}
                        </p>
                    )}
                    <DialogFooter>
                        <Button variant="outline" onClick={onClose} disabled={!!busy}>
                            取消
                        </Button>
                        {conflict ? (
                            <Button onClick={refreshTarget} disabled={!!busy}>
                                {busy === "refresh" ? "正在刷新…" : "读取最新结构"}
                            </Button>
                        ) : (
                            <Button onClick={submit} disabled={!!busy}>
                                {busy === "import" ? "正在导入…" : "确认导入"}
                            </Button>
                        )}
                    </DialogFooter>
                </div>
            </DialogContent>
        </Dialog>
    )
}
