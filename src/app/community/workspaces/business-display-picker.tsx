import { useState } from "react"
import { useQuery } from "@tanstack/react-query"
import type { WorkspaceDocument, WorkspaceQuery } from "@shared/schemas/workspace"
import type { WorkspaceTableColumn } from "@shared/schemas/workspace-blocks/table"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { getDatasourceSchema } from "@/services/api/datasources"
import { schemaQueryKey } from "../queries"
import { displayChoices } from "./business-display"

type Props = {
    block: Extract<WorkspaceDocument["components"][number], { type: "table" }>
    query: WorkspaceQuery
    close: () => void
    apply: (columns: WorkspaceTableColumn[]) => void
}

export function BusinessDisplayPicker({ block, query, close, apply }: Props) {
    const source = query.datasourceId
    const [selected, setSelected] = useState(new Map<string, string>())
    const schema = useQuery({
        queryKey: schemaQueryKey(source), queryFn: ({ signal }) => getDatasourceSchema(source, signal),
        refetchOnMount: "always", retry: false,
    })
    const choices = schema.data ? displayChoices(source, schema.data, query, block) : []
    const ready = !schema.isFetching && !schema.isError && schema.data && !schema.data.warnings.length
    const checked = choices.filter(({ column, id }) => selected.get(column.field) === id)
    return <Dialog open onOpenChange={open => { if (!open) close() }}>
        <DialogContent className="max-h-[90dvh] grid-rows-[auto_minmax(0,1fr)_auto]">
            <DialogHeader>
                <DialogTitle>应用业务规则</DialogTitle>
                <DialogDescription>只复制已确认的显示设置，保留已有格式和自定义表头。筛选使用原值。时间仅支持 UTC 和上海时区，不改变分组。</DialogDescription>
            </DialogHeader>
            <div className="grid gap-2 overflow-auto text-sm">
                {schema.isFetching ? <p role="status">正在读取业务规则…</p> : !ready ?
                    <Button variant="outline" onClick={() => void schema.refetch()}>读取不完整，重新读取</Button> :
                    !choices.length ? <p>没有可应用的规则。请在数据源中确认字段规则，或检查该列是否已有显示格式。</p> :
                    choices.map(({ column, id, detail }) => <label key={id} className="flex items-center gap-2 rounded-md border p-2 wrap-anywhere">
                        <input type="checkbox" checked={selected.get(column.field) === id} onChange={e => {
                            const next = new Map(selected)
                            if (e.target.checked) next.set(column.field, id)
                            else next.delete(column.field)
                            setSelected(next)
                        }} />
                        {column.field} → {column.label} · {detail}
                    </label>)}
            </div>
            <DialogFooter>
                <Button variant="outline" onClick={close}>取消</Button>
                <Button disabled={!ready || !checked.length} onClick={() => apply(checked.map(item => item.column))}>应用到布局</Button>
            </DialogFooter>
        </DialogContent>
    </Dialog>
}
