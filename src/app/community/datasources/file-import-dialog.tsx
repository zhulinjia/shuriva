import type { PublicDatasource } from "@shared/schemas/datasource"
import type { ImportTablePreview } from "@shared/schemas/file-import"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { NativeSelect } from "@/components/ui/native-select"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { useFileImport, type ExistingSource } from "./use-file-import"

type Props = { existing?: ExistingSource; onClose: () => void; onImported: (source: PublicDatasource, tableCount: number) => void }

function TableSample({ preview }: { preview: ImportTablePreview }) {
    return (
        <Table aria-label={`${preview.table} 数据预览`} className="text-xs">
            <TableHeader>
                <TableRow>
                    {preview.columns.map((column, index) => (
                        <TableHead key={column}>
                            {column}
                            {preview.columnTypes?.[index] === "unknown" && (
                                <span className="ml-2 font-normal text-muted-foreground">类型待首个非空值确定</span>
                            )}
                        </TableHead>
                    ))}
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

export function FileImportDialog({ existing, onClose, onImported }: Props) {
    const { target, name, setName, files, preview, choices, sampleIndex, setSampleIndex, busy, error, conflict, readPreview, changeChoice, refreshTarget, submit } = useFileImport(existing, onImported)

    return (
        <Dialog
            open
            onOpenChange={(open) => {
                if (!open && !busy) onClose()
            }}
        >
            <DialogContent className="max-h-[88svh] grid-rows-[auto_minmax(0,1fr)_auto] sm:max-w-2xl" showCloseButton={!busy}>
                <DialogHeader className="pr-7">
                    <DialogTitle>{target ? `导入到「${target.name}」` : "导入本地文件"}</DialogTitle>
                    <DialogDescription>
                        文件将保存到当前 Shuriva 实例。支持 UTF-8 CSV 和 Excel（.xlsx），每批最多 8 个文件，共 8 MiB。
                    </DialogDescription>
                </DialogHeader>
                <fieldset disabled={!!busy} className="min-w-0 space-y-4 overflow-y-auto px-1 py-1">
                    <label className="grid gap-1.5 text-sm">
                        选择文件
                        <Input
                            type="file"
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
                    {!target && (
                        <label className="grid gap-1.5 text-sm">
                            数据源名称
                            <Input maxLength={120} value={name} onChange={(event) => setName(event.target.value)} />
                        </label>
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
                    {preview?.tables.map((item, index) => {
                        const choice = choices[index]
                        const filename = preview.files[item.fileIndex].name
                        const title = /\.xlsx$/i.test(filename) ? `${filename} · ${item.sheet}` : filename
                        return (
                            <section key={`${item.fileIndex}-${item.sheet}`} className="min-w-0 space-y-3 rounded-lg border p-3">
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                    <label className="flex min-w-0 items-center gap-2">
                                        <input
                                            type="checkbox"
                                            checked={choice.selected}
                                            aria-label={`导入 ${title}`}
                                            onChange={(event) => changeChoice(index, { selected: event.target.checked })}
                                        />
                                        <span className="min-w-0 break-all font-medium">{title}</span>
                                    </label>
                                    <Button
                                        type="button"
                                        size="sm"
                                        variant="ghost"
                                        aria-expanded={sampleIndex === index}
                                        onClick={() => setSampleIndex(sampleIndex === index ? null : index)}
                                    >
                                        {sampleIndex === index ? "收起预览" : "预览数据"}
                                    </Button>
                                </div>
                                <p className="text-xs text-muted-foreground">
                                    {item.rowCount} 行 · {item.columns.length} 列
                                </p>
                                {sampleIndex === index && <TableSample preview={item} />}
                                {choice.selected && (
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
                                                            mode === "replace"
                                                                ? (target.tableNames.find((name) => name === item.table) ?? "")
                                                                : item.table
                                                        changeChoice(index, { mode, table })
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
                                                    onChange={(event) => changeChoice(index, { table: event.target.value })}
                                                >
                                                    <option value="">请选择要替换的表</option>
                                                    {target.tableNames.map((table) => (
                                                        <option key={table}>{table}</option>
                                                    ))}
                                                </NativeSelect>
                                            ) : (
                                                <Input
                                                    value={choice.table}
                                                    onChange={(event) => changeChoice(index, { table: event.target.value })}
                                                />
                                            )}
                                        </label>
                                        {choice.mode === "replace" && (
                                            <p className="text-xs text-muted-foreground sm:col-span-2">
                                                确认导入后，目标表的全部记录将更新为本次文件中的数据。
                                            </p>
                                        )}
                                    </div>
                                )}
                            </section>
                        )
                    })}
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
