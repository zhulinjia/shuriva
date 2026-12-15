import { useState } from "react"
import { ListChecks } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import type { WorkspaceQueryRow } from "@shared/schemas/workspace-results"
import { CopySelection } from "./copy-selection"
import type { CopyOptions } from "./copy-text"

type Picked = { page: readonly WorkspaceQueryRow[]; indexes: number[]; anchor?: number }

export function toggleRows(indexes: number[], index: number, anchor?: number) {
    const next = new Set(indexes)
    const start = anchor ?? index
    const removing = next.has(index)
    for (let n = Math.min(index, start); n <= Math.max(index, start); n++) {
        if (removing) next.delete(n)
        else next.add(n)
    }
    return [...next].sort((a, b) => a - b)
}

// An index is only valid for this exact response. It never identifies a database record.
export function usePageSelection(rows: readonly WorkspaceQueryRow[], ready: boolean, copy?: CopyOptions) {
    const [active, setActive] = useState(false)
    const [picked, setPicked] = useState<Picked>()
    if (picked && (picked.page !== rows || !ready)) setPicked(undefined)
    const selected = ready && picked?.page === rows ? picked.indexes : []
    const all = rows.map((_, i) => i)
    const enabled = active && ready && rows.length > 0
    return {
        active, selected,
        clear: () => setPicked(undefined),
        trigger: (active || (ready && rows.length > 0)) && (
            <Button type="button" variant={active ? "secondary" : "ghost"} size="icon-sm" title={active ? "结束选择" : "选择行"}
                aria-label={active ? "结束选择" : "选择行"} aria-pressed={active}
                onClick={() => { setActive(!active); setPicked(undefined) }}><ListChecks /></Button>
        ),
        header: enabled && (
            <Checkbox aria-label="选择本页全部行" checked={selected.length === rows.length}
                indeterminate={selected.length > 0 && selected.length < rows.length}
                onCheckedChange={(checked) => setPicked({ page: rows, indexes: checked ? all : [] })} />
        ),
        cell: enabled ? (_row: WorkspaceQueryRow, index: number) => (
            <Checkbox aria-label={`选择第 ${index + 1} 行`} checked={selected.includes(index)} onClick={(event) => {
                const indexes = toggleRows(selected, index, event.shiftKey ? picked?.anchor : undefined)
                setPicked({ page: rows, indexes, anchor: index })
            }} />
        ) : undefined,
        bar: enabled && (
            <div className="flex flex-wrap items-center gap-2 border-b bg-muted/40 px-3 py-1 text-xs">
                <span role="status">本页已选 {selected.length} / {rows.length} 行</span>
                {copy && copy.displayedRows.length === rows.length && <CopySelection options={copy} selected={selected} />}
                <Button size="xs" variant="ghost" onClick={() => setPicked({ page: rows, indexes: all.filter((n) => !selected.includes(n)) })}>
                    反选
                </Button>
                <Button size="xs" variant="ghost" onClick={() => setPicked(undefined)}>清空选择</Button>
                <span className="text-muted-foreground">Shift 连选，翻页或刷新后清空</span>
            </div>
        ),
    }
}
