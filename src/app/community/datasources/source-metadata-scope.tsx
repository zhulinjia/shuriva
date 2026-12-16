import { useState } from "react"
import { ChevronDown, Database } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverDescription, PopoverTitle, PopoverTrigger } from "@/components/ui/popover"
import type { DatasourcePreferences, DatasourceTable } from "@shared/schemas/datasource-metadata"

type Scope = DatasourcePreferences["aiScope"]
export type ScopeMemory = { revision: number; tables: Scope["tables"] } | undefined
type ScopeHistory = { last: ScopeMemory; remember: (scope: ScopeMemory) => void }

export function SourceMetadataScope({ disabled, memory, revision, tables, scope, onChange }: {
    disabled: boolean
    memory: ScopeHistory
    revision: number
    tables: DatasourceTable[]
    scope: Scope
    onChange: (value: Scope) => void
}) {
    const [open, setOpen] = useState(false)
    function choose(mode: Scope["mode"]) {
        if (mode === "all") {
            memory.remember({ revision, tables: scope.tables })
            onChange({ ...scope, mode })
        } else {
            const selected = memory.last?.revision === revision ? memory.last.tables : scope.tables.length
                ? scope.tables : tables.map(table => ({ name: table.name, columns: table.columns.map(c => c.name) }))
                    .filter(table => table.columns.length)
            onChange({ ...scope, mode, tables: selected })
        }
        setOpen(false)
    }
    return <Popover open={open && !disabled} onOpenChange={setOpen}>
        <PopoverTrigger render={<Button variant="ghost" size="sm" disabled={disabled} aria-label="AI 范围" title="AI 范围" className="shrink-0" />}>
            <Database className="size-3.5" aria-hidden /><span className="hidden sm:inline">AI 范围</span>
            <span className="hidden text-xs text-muted-foreground lg:inline">
                {scope.mode === "all" ? "全部授权字段" : "仅选中字段"}
            </span>
            <ChevronDown className="hidden sm:block" aria-hidden />
        </PopoverTrigger>
        <PopoverContent align="end" className="max-h-[var(--available-height)] w-80 max-w-[90vw] gap-2 overflow-y-auto p-3">
            <PopoverTitle>整个数据源的 AI 范围</PopoverTitle>
            <PopoverDescription className="text-xs leading-5">适用于所有表。只提供授权结构，不发送查询记录。</PopoverDescription>
            <fieldset className="space-y-1">
                {(["all", "selected"] as const).map(mode => {
                    const label = mode === "all" ? "全部授权字段（默认）" : "仅选择的表和字段"
                    return <label key={mode} className="flex cursor-pointer items-start gap-2 rounded-md p-2 hover:bg-muted has-checked:bg-muted">
                        <input type="radio" name="ai-scope" aria-label={label} checked={scope.mode === mode}
                            className="mt-0.5 size-4 shrink-0 accent-primary" onChange={() => choose(mode)} />
                        <span>{label}<span className="mt-0.5 block text-xs leading-5 text-muted-foreground">
                            {mode === "all" ? "包括新增字段，保留单独排除的表和字段。" : "在「AI 使用」列勾选，新增字段默认不提供。"}
                        </span></span>
                    </label>
                })}
            </fieldset>
        </PopoverContent>
    </Popover>
}
