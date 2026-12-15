import { useState } from "react"
import { ArrowDown, ArrowUp, ChevronDown, Columns3, Pin, RotateCcw } from "lucide-react"
import type { WorkspaceQuery, WorkspaceTableColumn as Column } from "@shared/schemas/workspace"
import type { BlockConfig, BlockResult } from "../../shared/types"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { NativeSelect } from "@/components/ui/native-select"
import { Sheet, SheetClose, SheetContent, SheetDescription, SheetHeader, SheetTitle, SheetTrigger } from "@/components/ui/sheet"
import { clampWidth, maxWidth, minWidth } from "./preferences"
import type { TableLayout } from "./use-table-layout"
import { FormatSettings } from "./format-settings"
import type { DisplayFormulaTools } from "./display-formula-types"

type SettingsProps = {
    layout: TableLayout
    query: WorkspaceQuery
    result: BlockResult
    formula?: DisplayFormulaTools
    transforms?: BlockConfig<"table">["transforms"]
    onLayoutCommit?: (columns: Column[]) => void
    onFormat?: (column: Column) => void
}

function ColumnOptions({ column, layout, query, result, formula, onFormat, transforms }: SettingsProps & { column: Column }) {
    const { field, label = field } = column
    const scripted = transforms?.some(({ target }) => target === field)
    return (
        <div className="grid grid-cols-2 items-end gap-3 rounded-md bg-muted/40 p-3 text-xs">
            <label className="grid gap-1">
                固定位置
                <NativeSelect
                    size="sm"
                    aria-label={label + "固定位置"}
                    value={column.pin ?? "none"}
                    onChange={(event) => layout.change(field, { pin: event.target.value as Column["pin"] })}
                >
                    <option value="none">不固定</option>
                    <option value="left">固定到左侧</option>
                    <option value="right">固定到右侧</option>
                </NativeSelect>
            </label>
            <label className="grid gap-1">
                对齐方式
                <NativeSelect
                    size="sm"
                    aria-label={label + "对齐方式"}
                    value={column.align ?? "left"}
                    onChange={(event) => layout.change(field, { align: event.target.value as Column["align"] })}
                >
                    <option value="left">左对齐</option>
                    <option value="center">居中</option>
                    <option value="right">右对齐</option>
                </NativeSelect>
            </label>
            <label className="grid gap-1">
                列宽（像素）
                <Input
                    key={column.width ?? "auto"}
                    className="h-7"
                    aria-label={label + "列宽"}
                    placeholder="自动"
                    type="number"
                    min={minWidth}
                    max={maxWidth}
                    defaultValue={column.width ?? ""}
                    onBlur={(event) => {
                        const input = event.currentTarget
                        const width = input.value === "" ? undefined : clampWidth(input.valueAsNumber)
                        input.value = width?.toString() ?? ""
                        if (width !== column.width) layout.change(field, { width })
                    }}
                    onKeyDown={(event) => { if (event.key === "Enter") event.currentTarget.blur() }}
                />
            </label>
            <label className="flex h-7 items-center gap-2">
                <Checkbox
                    aria-label={label + "自动换行"}
                    checked={column.wrap !== false}
                    onCheckedChange={(wrap) => layout.change(field, { wrap })}
                />
                自动换行
            </label>
            {onFormat && <FormatSettings key={scripted ? "header" : "format"} scripted={scripted} column={column}
                columns={layout.columns} query={query} result={result} formula={formula} onSave={(patch) => onFormat({ field, ...patch })} />}
        </div>
    )
}

function ColumnList({ layout, query, result, formula, onFormat, transforms }: SettingsProps) {
    const [search, setSearch] = useState("")
    const [expanded, setExpanded] = useState<string>()
    const term = search.trim().toLowerCase()
    const matching = layout.columns.filter(({ label, field }) => [label, field].some((value) => value?.toLowerCase().includes(term)))
    return (
        <>
            <div className="flex items-center justify-between gap-2 px-4">
                <Input type="search" aria-label="搜索列" placeholder="搜索列名或字段" value={search} onChange={(e) => setSearch(e.target.value)} />
                <Button size="sm" variant="ghost" disabled={layout.visible.length === layout.columns.length} onClick={layout.showAll}>全部显示</Button>
            </div>
            <div className="mt-3 min-h-0 flex-1 overflow-y-auto border-y px-4 py-1">
                {!matching.length && <p className="py-4 text-center text-muted-foreground">没有匹配的列</p>}
                {matching.map((column) => {
                    const { field, label = field, pin } = column
                    const index = layout.columns.indexOf(column)
                    const open = expanded === field
                    return (
                        <div key={field} className="py-0.5">
                            <div className="flex items-center gap-1">
                                <Checkbox
                                    aria-label={"显示列 " + label}
                                    className="mx-2"
                                    checked={!column.hidden}
                                    disabled={!column.hidden && layout.visible.length === 1}
                                    onCheckedChange={(checked) => layout.change(field, { hidden: !checked })}
                                />
                                <button
                                    type="button"
                                    className="flex min-w-0 flex-1 items-center gap-1.5 rounded-md px-1.5 py-2 text-left hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
                                    aria-expanded={open}
                                    aria-label={"设置列 " + label}
                                    onClick={() => setExpanded(open ? undefined : field)}
                                    title={field}
                                >
                                    <span className="min-w-0 flex-1 truncate">{label}</span>
                                    {pin && pin !== "none" && <span className="inline-flex items-center text-xs text-muted-foreground">
                                        <Pin className="size-3" />{pin === "left" ? "左" : "右"}
                                    </span>}
                                    <ChevronDown aria-hidden className={open ? "size-3.5 rotate-180" : "size-3.5"} />
                                </button>
                                <Button
                                    variant="ghost" size="icon-sm" aria-label={"上移 " + label} disabled={index <= 0 || Boolean(term)}
                                    onClick={() => layout.move(field, layout.columns[index - 1].field)}
                                ><ArrowUp /></Button>
                                <Button
                                    variant="ghost" size="icon-sm" aria-label={"下移 " + label}
                                    disabled={index === layout.columns.length - 1 || Boolean(term)}
                                    onClick={() => layout.move(field, layout.columns[index + 1].field)}
                                ><ArrowDown /></Button>
                            </div>
                            {open && <ColumnOptions column={column} layout={layout} query={query} result={result} formula={formula}
                                transforms={transforms} onFormat={onFormat} />}
                        </div>
                    )
                })}
            </div>
        </>
    )
}

export function ColumnSettings({ layout, query, result, formula, onLayoutCommit, onFormat, transforms }: SettingsProps) {
    return (
        <Sheet>
            <SheetTrigger render={<Button type="button" size="sm" variant="ghost" />}><Columns3 aria-hidden />列设置</SheetTrigger>
            <SheetContent className="gap-0 data-[side=right]:w-full">
                <SheetHeader className="gap-1 pr-12">
                    <SheetTitle>列设置</SheetTitle>
                    <SheetDescription>
                        {layout.persistent && !layout.failed ? "调整自动保存在本机。" : "调整仅在本次查看时生效。"}
                        拖动表头排序列，双击分隔线适应内容。
                    </SheetDescription>
                </SheetHeader>
                <div className="mb-4 flex flex-wrap items-center justify-between gap-2 px-4">
                    <span>行高</span>
                    <div className="flex gap-1">
                        {([["compact", "紧凑"], ["normal", "标准"], ["relaxed", "宽松"]] as const).map(([id, title]) => (
                            <Button
                                size="sm" key={id} variant={layout.density === id ? "secondary" : "ghost"}
                                aria-pressed={layout.density === id} onClick={() => layout.setDensity(id)}
                            >{title}</Button>
                        ))}
                    </div>
                </div>
                <ColumnList layout={layout} query={query} result={result} formula={formula} transforms={transforms} onFormat={onFormat} />
                <div className="flex flex-wrap items-center justify-between gap-1 p-3">
                    <Button size="sm" variant="ghost" onClick={layout.reset}><RotateCcw aria-hidden />恢复默认</Button>
                    {onLayoutCommit && (
                        <SheetClose render={<Button size="sm" variant="outline" disabled={!layout.hasChanges} onClick={() => onLayoutCommit(layout.columns)} />}>
                            设为默认布局
                        </SheetClose>
                    )}
                    <SheetClose render={<Button size="sm" />}>完成</SheetClose>
                </div>
            </SheetContent>
        </Sheet>
    )
}
