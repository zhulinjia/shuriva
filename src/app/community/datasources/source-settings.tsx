import { useMutation, useQueryClient } from "@tanstack/react-query"
import type { TableAccess } from "@shared/schemas/source-access"
import type { SuggestedRelation } from "@shared/schemas/source-insights"
import { Button } from "@/components/ui/button"
import { acceptStructure, checkRelation } from "@/services/api/source-insights"
import { schemaQueryKey } from "../queries"
import type { SourceSettings, TableSettings } from "./source-settings-types"
import { SourceImpactButton } from "./source-impact"

export function StructureChanges({ id, current, preferences, change, hasDraft, stale }: SourceSettings & { stale: TableAccess[] }) {
    const client = useQueryClient()
    const catalog = current.catalog
    const accept = useMutation({
        mutationFn: (version: string) => acceptStructure(id, version),
        onSuccess: () => client.invalidateQueries({ queryKey: schemaQueryKey(id) }),
    })
    const missing = preferences.semantics?.filter(r => !current.tables.some(t => t.name === r.table)) ?? []
    if (!catalog || (catalog.version === catalog.baseline && !stale.length && !missing.length)) return null
    return <section className="space-y-2 border-b bg-muted/35 px-4 py-2 text-sm wrap-anywhere">
        <div className="flex flex-wrap items-center justify-between gap-2">
            <strong>{!catalog.complete ? "结构读取不完整" : !catalog.baseline ? "尚未建立结构基准" : "数据结构变更"}</strong>
            {catalog.version !== catalog.baseline && <div className="flex flex-wrap gap-2">
                <SourceImpactButton id={id} changed={!!catalog.baseline} disabled={accept.isPending} hasDraft={hasDraft} />
                <Button size="sm" variant="outline" disabled={!catalog.complete || hasDraft || accept.isPending || !!stale.length}
                    onClick={() => accept.mutate(catalog.version)}>确认当前结构</Button>
            </div>}
        </div>
        {catalog.baseline && <details>
            <summary className="cursor-pointer">新增 {catalog.added.length} · 变更 {catalog.changed.length} · 移除 {catalog.removed.length}</summary>
            {!!catalog.added.length && <p>新增表　{catalog.added.join("、")}</p>}
            {!!catalog.changed.length && <p>变更表　{catalog.changed.join("、")}</p>}
            {!!catalog.removed.length && <p>移除表　{catalog.removed.join("、")}</p>}
        </details>}
        {stale.map(rule => {
            const table = current.tables.find(t => t.name === rule.name)
            const exists = (name: string) => table?.columns.some(c => c.name === name)
            return <div key={rule.name} className="flex flex-wrap items-center gap-2">
                <p role="alert">「{rule.name}」权限无法匹配，已暂停读取。请为更名后的字段重新设置限制，再保存。</p>
                <Button size="sm" variant="outline" disabled={!catalog.complete} onClick={() => change(prev => ({
                    ...prev, access: { ...prev.access, tables: prev.access!.tables.flatMap(t => t.name !== rule.name ? [t] : !table ? [] : [{
                        ...t, columns: t.columns?.filter(c => exists(c.name)), row: t.row && exists(t.row.field) ? t.row : undefined,
                    }]) },
                }))}>移除失效权限项</Button>
            </div>
        })}
        {missing.map(rule => <div className="flex flex-wrap items-center gap-2" key={rule.id}>
            <span>「{rule.table}」规则已暂停 · {rule.label}</span>
            <Button variant="outline" size="sm" disabled={!catalog.complete}
                onClick={() => change(prev => ({ ...prev, semantics: prev.semantics?.filter(r => r.id !== rule.id) }))}>移除失效规则</Button>
        </div>)}
        {accept.isError && <p role="alert">结构可能已变化，请刷新后重新核对。</p>}
    </section>
}

type SuggestionSettings = Omit<TableSettings, "preferences"> & Pick<TableSettings["preferences"], "access" | "relations">

function RelationSuggestion({ settings, item }: { settings: SuggestionSettings; item: SuggestedRelation }) {
    const { id, change, access, relations, hasDraft } = settings
    const pair = item.mappings[0]!
    const check = useMutation({ mutationFn: () => checkRelation(id, item), gcTime: 0 })
    const ready = [item.fromTable, item.toTable].every(name => access?.tables.some(t => t.name === name && t.profile))
    const present = relations.some(r => r.fromTable === item.fromTable && r.toTable === item.toTable &&
        r.mappings.length === 1 && r.mappings[0]?.from === pair.from && r.mappings[0]?.to === pair.to)
    const stats = check.data
    return <div className="space-y-2 border-t pt-2 text-sm wrap-anywhere">
        <p>{item.fromTable}.{pair.from} → {item.toTable}.{pair.to}</p>
        <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" variant="outline" disabled={!ready || check.isPending || hasDraft}
                onClick={() => check.mutate()}>抽样验证</Button>
            <Button size="sm" disabled={present} onClick={() => change(prev => ({
                ...prev, relations: [...prev.relations, { ...item, description: "", id: crypto.randomUUID() }],
            }))}>{present ? "已添加" : "确认关联"}</Button>
            {!ready && <span className="text-xs text-muted-foreground">抽样前请在两张表的「权限与分析 → 字段分析」中开启分析并保存。</span>}
        </div>
        {check.isError && <p role="alert">验证失败，请检查两侧字段权限和类型。</p>}
        {stats && !hasDraft && <p role="status">抽样 {stats.sampled} 条 · 匹配 {stats.matched} · 未匹配 {stats.unmatched} · 空值 {stats.nulls}</p>}
    </div>
}

export function RelationSuggestions(settings: SuggestionSettings) {
    const { current, table } = settings
    const suggestions = current.suggestions?.filter(item => item.fromTable === table.name) ?? []
    if (!suggestions.length) return null
    return <section className="space-y-3 border-t p-4">
        <h3 className="font-medium">关联建议</h3>
        <p className="text-xs text-muted-foreground">根据字段名、类型和主键推测。样本仅供参考，确认并保存后可用于查询。</p>
        {suggestions.map(item => <RelationSuggestion key={JSON.stringify([item, current.preferences.revision])} settings={settings} item={item} />)}
    </section>
}
