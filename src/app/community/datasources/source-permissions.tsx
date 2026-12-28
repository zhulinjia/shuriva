import { useState } from "react"
import { Button } from "@/components/ui/button"
import { FieldPermissions } from "./field-permissions"
import { selectable, selectTables, type FieldContext } from "./field-permission-model"
import { FieldAnalysis } from "./field-analysis"
import { DescriptionAction } from "./source-descriptions"
import type { TableSettings } from "./source-settings-types"

export function SourcePermissions({ context, refreshFailed, ...settings }: TableSettings & { context: FieldContext; refreshFailed: boolean }) {
    const { table, preferences, change } = settings
    const [analysis, setAnalysis] = useState(false)
    const { rule, available } = context
    return <div className="min-w-0 text-sm">
        <div className="space-y-1 border-b px-3 py-2">
            <div className="flex min-h-8 flex-wrap items-center justify-between gap-2">
                <label className="flex items-center gap-2 font-medium">
                    <input type="checkbox" className="size-4 accent-primary" aria-label="允许读取此表"
                        checked={!!rule} disabled={!selectable(table) && !rule} onChange={event => {
                            const enabled = event.target.checked
                            change(previous => ({ ...previous, access: selectTables(previous.access, [table], enabled) }))
                        }} />
                    允许读取此表
                </label>
                <div className="flex flex-wrap gap-1.5">
                    <Button variant="ghost" size="sm" disabled={!available} aria-expanded={analysis}
                        onClick={() => setAnalysis(!analysis)}>字段分析</Button>
                    <DescriptionAction id={settings.id} label={table.name} draft={settings.hasDraft}
                        disabled={refreshFailed} restricted={!available || !rule?.columns.length} reanalyze
                        table={{ name: table.name, revision: preferences.revision, fileRevision: settings.current.fileRevision }} />
                </div>
            </div>
            <p className="text-xs leading-5 text-muted-foreground">
                {!selectable(table) ? "请选择可读取的表或分区。" :
                    "可读字段的结构对 AI 可见。普通字段自动开放取值，敏感、不确定和未分析字段默认关闭。补全和生成工作台时，助手可将已开放字段的少量去重值发送给模型，生成并保存显示名称和颜色。重新分析会保留手动设置。"}
            </p>
        </div>
        {analysis && available && rule && <section className="space-y-2 border-b bg-muted/20 px-3 py-3">
            <p className="text-xs text-muted-foreground">手动分析最多抽取 200 条，结果不会发送给 AI。</p>
            <FieldAnalysis key={preferences.revision} id={settings.id} table={table} rule={rule} hasDraft={settings.hasDraft} />
        </section>}
        {rule && <FieldPermissions context={context} {...settings} />}
    </div>
}
