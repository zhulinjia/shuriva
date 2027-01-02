import { useCallback, useState } from "react"
import { useEventCallback } from "@/components/ui/use-event-callback"
import { Button } from "@/components/ui/button"
import { SelectedRow } from "./selected-row"
import type { WorkspaceQueryRow } from "@shared/schemas/workspace-results"
import { RowCheckbox, SelectionCheckbox } from "./row-checkbox"
import { CopySelection } from "./copy-selection"
import type { CopyOptions } from "./copy-text"

type SelectionScope = { key: string; revision: number }
type Picked = { scope?: SelectionScope; page: readonly WorkspaceQueryRow[]; indexes: number[]; anchor?: number }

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
export function usePageSelection(copy: CopyOptions, ready: boolean, linear = true, scope?: SelectionScope) {
    const { rows } = copy
    const [picked, setPicked] = useState<Picked>()
    if (picked && (picked.page !== rows || !ready)) {
        // An unrelated workspace save revalidates all reads. Keep selection dormant during
        // that one transition and only rebind to a fully identical, newly authorized page.
        const recheck = scope && picked.scope && scope.key === picked.scope.key &&
            scope.revision === picked.scope.revision + 1
        if (!recheck) setPicked(undefined)
        else if (ready) setPicked(JSON.stringify(picked.page) === JSON.stringify(rows)
            ? { ...picked, scope, page: rows } : undefined)
    }
    const selected = ready && picked?.page === rows ? picked.indexes : []
    const toggle = useEventCallback((index: number, shift: boolean) => {
        const indexes = toggleRows(selected, index, linear && shift ? picked?.anchor : undefined)
        setPicked({ scope, page: rows, indexes, anchor: index })
    })
    const all = rows.map((_, i) => i)
    const checked = new Set(selected)
    const cell = useCallback((index: number, selected: boolean) => (
        <RowCheckbox index={index} disabled={!ready} checked={selected} toggle={toggle} />
    ), [ready, toggle])
    return {
        selected, checked, cell,
        header: (
            <SelectionCheckbox
                aria-label="选择本页全部行" disabled={!ready || !rows.length}
                checked={rows.length > 0 && selected.length === rows.length}
                indeterminate={selected.length > 0 && selected.length < rows.length}
                onCheckedChange={(checked) => setPicked({ scope, page: rows, indexes: checked ? all : [] })} />
        ),
        bar: selected.length > 0 && (
            <div className="flex flex-wrap items-center gap-2 border-t bg-muted/40 px-3 py-1 text-xs">
                <span role="status">本页已选 {selected.length} / {rows.length} 行</span>
                <CopySelection options={copy} selected={selected} />
                {selected.length === 1 && <SelectedRow key={selected[0]} page={copy} initial={selected[0]!} linear={linear} />}
                <Button size="xs" variant="ghost" onClick={() => setPicked({ scope, page: rows, indexes: all.filter((n) => !checked.has(n)) })}>
                    反选
                </Button>
                <Button size="xs" variant="ghost" onClick={() => setPicked(undefined)}>清空选择</Button>
                <span className="hidden text-muted-foreground sm:inline">{linear && "Shift 连选，"}翻页后清空。选中时暂停自动刷新。</span>
            </div>
        ),
    }
}
