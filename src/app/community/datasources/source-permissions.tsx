import { useState } from "react"
import { ChartNoAxesColumn, Settings2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { canRead, tablePolicy, type TableAccess } from "@shared/schemas/source-access"
import { FieldPermissions } from "./field-permissions"
import { changeTable, operations, type FieldContext } from "./field-permission-model"
import { FieldAnalysis } from "./field-analysis"
import { PolicyDrawer } from "./field-settings"
import { changeMode, changeTableAi, tableLabels, tableMode, type TableMode } from "./table-access"
import { TablePermissionSettings } from "./table-permission-settings"
import { selectStyle, type TableSettings } from "./source-settings-types"

type Props = TableSettings & { context: FieldContext; file: boolean }

function FieldAnalysisSection({ context, settings, update }: {
    context: FieldContext
    settings: TableSettings
    update: (patch: Partial<TableAccess>) => void
}) {
    const { table, id, preferences, hasDraft } = settings
    const { available, rule } = context
    return <section className="space-y-2 border-b bg-muted/20 px-3 py-3">
        <label className="flex items-center gap-2 font-medium">
            <input type="checkbox" className="size-4 accent-primary" checked={!!rule?.profile}
                disabled={!available && !rule?.profile} onChange={e => update({ profile: e.target.checked || undefined })} />
            允许字段分析
        </label>
        <p className="text-xs leading-5 text-muted-foreground">保存后可手动分析。按行范围最多抽取 200 条，结果不发送给 AI。</p>
        {rule?.profile && available && <FieldAnalysis key={JSON.stringify([table.name, preferences.revision])}
            id={id} table={table} rule={rule} hasDraft={hasDraft} />}
    </section>
}

export function SourcePermissions({ context, file, ...settings }: Props) {
    const { table, preferences, change, current } = settings
    const [editing, setEditing] = useState(false)
    const [analysis, setAnalysis] = useState(false)
    const [pending, setPending] = useState<TableMode>()
    const { access } = preferences
    const { name } = table
    const { available, rule, configured } = context
    const raw = access?.tables.find(entry => entry.name === name)
    const mode = tableMode(raw)
    const writable = !file && table.kind === "table" && !table.partitioned
    const version = JSON.stringify([current.preferences.revision, current.fileRevision, current.catalog?.version, table.fingerprint])
    const inherited = access?.tableDefault
    const defaultLabel = inherited && inherited !== "request" ? "默认 · " + tableLabels[inherited] : tableLabels.inherit
    function update(patch: Partial<TableAccess>) {
        change(previous => ({ ...previous, access: changeTable(previous.access, name, patch) }))
        setPending(undefined)
    }
    function choose(next: TableMode | "custom") {
        if (next === "custom") return setEditing(true)
        const patch = changeMode(next)
        const target = tablePolicy(changeTable(access, name, patch), name)
        const added = canRead(target) && (!available || writable &&
            operations.some(([key]) => rule?.[key] === false && target?.[key] !== false))
        if (added || (table.kind === "view" && next === "query")) setPending(next)
        else update(patch)
    }
    return <div className="@container min-w-0 text-sm">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b px-3 py-2">
            <label className="flex min-w-0 items-center gap-2 font-medium">
                <span className="hidden shrink-0 @min-[390px]:inline">表权限</span>
                <select aria-label="表访问策略" className={selectStyle} value={mode}
                    onChange={e => choose(e.target.value as TableMode | "custom")}>
                    <option value="inherit">{defaultLabel}</option>
                    <option value="query" disabled={!!table.partitioned || table.kind === "unknown"}>仅查询</option>
                    {writable && <option value="request">可申请写入</option>}
                    <option value="blocked">禁止访问</option>
                    <option value="custom">自定义</option>
                </select>
            </label>
            <label className="flex items-center gap-1.5 has-disabled:text-muted-foreground">
                <input type="checkbox" className="size-4 accent-primary" aria-label="允许 AI 使用此表"
                    checked={available && context.tableAi} disabled={!available}
                    onChange={e => {
                        const allow = e.target.checked
                        change(previous => changeTableAi(previous, name, allow))
                    }} />
                AI 使用
            </label>
            <div className="ml-auto flex items-center gap-0.5">
                <Button variant="ghost" size="sm" title="字段分析" aria-label="字段分析" aria-expanded={analysis}
                    onClick={() => setAnalysis(!analysis)}>
                    <ChartNoAxesColumn aria-hidden /><span className="hidden @min-[490px]:inline">字段分析</span>
                </Button>
                <Button variant="ghost" size="sm" title="高级设置" aria-label="高级设置" onClick={() => setEditing(true)}>
                    <Settings2 aria-hidden /><span className="hidden @min-[490px]:inline">高级设置</span>
                </Button>
            </div>
            {(!available || rule?.row) && <span className="text-xs text-warning">{available ? "已限行" : "已暂停读取"}</span>}
        </div>
        {pending && <PolicyDrawer title={"调整表权限 · " + name} description="应用到草稿，保存更改后生效。"
            version={version} close={() => setPending(undefined)} apply={() => update(changeMode(pending))}>
            <p>将切换为「{pending === "inherit" ? defaultLabel : tableLabels[pending]}」，保留原有行范围和字段限制。</p>
            {table.kind === "view" && <p className="text-warning">授权读取视图前，请核对它依赖的表和字段。</p>}
            {writable && (pending === "request" || pending === "inherit" && (inherited ?? "request") === "request") &&
                <p className="text-warning">将允许申请新增、更新和删除。每次执行仍需单独授权。</p>}
        </PolicyDrawer>}
        {editing && <TablePermissionSettings configured={configured} table={table} rule={rule ?? { name }}
            exportBlocked={access?.exportDefault === false} writable={writable}
            version={version} change={change} close={() => setEditing(false)} />}
        {configured && table.partitioned &&
            <p className="px-4 pt-2 text-xs text-warning">当前权限下无法读取分区父表，请选择已授权的分区。</p>}
        {analysis && <FieldAnalysisSection context={context} settings={settings} update={update} />}
        <FieldPermissions key={name} version={version} context={context} {...settings} />
    </div>
}
