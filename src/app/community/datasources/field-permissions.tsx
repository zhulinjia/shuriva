import { useState } from "react"
import type { FieldAnalysis } from "@shared/schemas/datasource-metadata"
import { tablePolicy } from "@shared/schemas/source-access"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { NativeSelect } from "@/components/ui/native-select"
import { autoAllowsAiValues } from "@shared/datasource-metadata"
import { restoreRecommendations, selectColumns, type FieldContext } from "./field-permission-model"
import type { TableSettings } from "./source-settings-types"

function Recommendation({ analysis }: { analysis?: FieldAnalysis }) {
    if (!analysis) return <span className="text-xs text-muted-foreground">未分析</span>
    const status = { normal: "普通", sensitive: "敏感", uncertain: "不确定" }[analysis.sensitivity]
    return <details className="text-xs leading-5 text-muted-foreground">
        <summary className="cursor-pointer">
            <span className={analysis.sensitivity !== "normal" ? "text-warning" : undefined}>{status}</span>
            {autoAllowsAiValues(analysis) ? " · 默认开放取值" : " · 默认关闭取值"}
        </summary>
        <p>{analysis.businessRole} · {analysis.reason}</p>
    </details>
}

export function FieldPermissions({ table, context, current, preferences, change }: TableSettings & { context: FieldContext }) {
    const [search, setSearch] = useState("")
    const [filter, setFilter] = useState("all")
    const notes = preferences.tables.find(item => item.name === table.name)
    const fields = new Map(notes?.columns.map(column => [column.name, column]))
    const manual = new Set(context.rule?.columns.filter(c => c.permissionOrigin === "user").map(c => c.name))
    const saved = new Set(tablePolicy(current.preferences.access, table.name)?.columns.map(c => c.name))
    const term = search.trim().toLocaleLowerCase()
    const rows = table.columns.map(column => {
        const note = fields.get(column.name)
        const analysis = note?.analysis
        const access = context.inspect(column)
        const overridden = manual.has(column.name)
        const restorable = access.readable && saved.has(column.name) && analysis &&
            (overridden || access.allowAiValues !== autoAllowsAiValues(analysis))
        return { name: column.name, description: note?.description || column.comment, analysis,
            manual: overridden, restorable, ...access }
    }).filter(row => {
        if (term && !row.name.toLocaleLowerCase().includes(term) && !row.description?.toLocaleLowerCase().includes(term)) return false
        switch (filter) {
            case "all": return true
            case "unassessed": return !row.analysis
            case "values": return row.allowAiValues
            case "manual": return row.manual
            default: return row.analysis?.sensitivity === filter
        }
    })
    const readable = rows.filter(row => row.readable)
    const enabled = readable.filter(row => row.allowAiValues)
    const restorable = readable.filter(row => row.restorable)
    const restore = (names: string[]) => change(previous => restoreRecommendations(previous, table.name, names))

    function toggle(names: string[], key: "read" | "values", enabled: boolean) {
        change(previous => ({ ...previous, access: selectColumns(previous.access, table.name, names, key, enabled) }))
    }

    function group(key: "read" | "values", label: string, names: string[], count: number) {
        const all = names.length > 0 && count === names.length
        return <label className="flex items-center gap-1">
            <input type="checkbox" aria-label={"当前结果全部" + label} disabled={!names.length || !context.available}
                className="size-4 accent-primary" checked={all}
                ref={input => { if (input) input.indeterminate = !all && count > 0 }}
                onChange={event => toggle(names, key, event.target.checked)} />
            {label}
        </label>
    }

    return <section aria-label="字段权限" className="px-3 py-2">
        <div className="flex flex-wrap items-center gap-2 pb-2">
            <Input type="search" className="min-w-32 flex-1 basis-36 sm:max-w-56" aria-label="搜索权限字段" placeholder="搜索字段或说明"
                value={search} onChange={event => setSearch(event.target.value)} />
            <NativeSelect aria-label="筛选权限字段" value={filter} onChange={event => setFilter(event.target.value)}>
                <option value="all">全部字段</option>
                <option value="sensitive">敏感</option>
                <option value="uncertain">不确定</option>
                <option value="unassessed">未分析</option>
                <option value="normal">普通</option>
                <option value="values">已开放取值</option>
                <option value="manual">手动设置</option>
            </NativeSelect>
            <Button size="sm" variant="outline" disabled={!restorable.length}
                title="仅应用当前结果中已保存读取权限且已分析的字段，会替换手动设置。保存后生效。"
                onClick={() => restore(restorable.map(row => row.name))}>应用 AI 推荐（{restorable.length}）</Button>
        </div>
        <p className="pb-2 text-xs leading-5 text-muted-foreground">
            当前 {rows.length} 列 · 可读 {readable.length} · AI 取值 {enabled.length} · 敏感 {rows.filter(r => r.analysis?.sensitivity === "sensitive").length} · 未分析 {rows.filter(r => !r.analysis).length}
        </p>
        <table aria-label="字段权限" className="w-full table-fixed text-left text-sm">
            <thead className="sticky top-0 bg-muted text-xs">
                <tr>
                    <th className="px-2 py-2 font-medium">字段</th>
                    <th className="w-16 pl-2 font-medium">{group("read", "读取", rows.map(r => r.name), readable.length)}</th>
                    <th className="w-20 pl-2 font-medium">{group("values", "AI 取值", readable.map(r => r.name), enabled.length)}</th>
                </tr>
            </thead>
            <tbody>{rows.map(row => <tr key={row.name} className="border-b hover:bg-muted/30">
                <th scope="row" className="px-2 py-2 font-normal wrap-anywhere">
                    <div className="flex flex-wrap items-center gap-x-2">
                        <span className="font-medium">{row.name}</span>
                        {row.description && <span className="line-clamp-1 text-xs text-muted-foreground" title={row.description}>{row.description}</span>}
                    </div>
                    <div className="flex flex-wrap items-start gap-x-2">
                        <Recommendation analysis={row.analysis} />
                        {row.restorable &&
                            <Button variant="link" size="xs" className="h-5 px-0" aria-label={row.name + " 恢复 AI 推荐"}
                                onClick={() => restore([row.name])}>恢复推荐</Button>}
                    </div>
                </th>
                <td className="pl-2 align-middle"><input type="checkbox" className="block size-4 accent-primary" disabled={!context.available}
                    aria-label={row.name + " 允许读取"} checked={row.readable}
                    onChange={event => toggle([row.name], "read", event.target.checked)} /></td>
                <td className="pl-2 align-middle"><input type="checkbox" className="block size-4 accent-primary" disabled={!row.readable}
                    aria-label={row.name + " AI 取值"} checked={row.allowAiValues}
                    onChange={event => toggle([row.name], "values", event.target.checked)} /></td>
            </tr>)}</tbody>
        </table>
        {!rows.length && <p className="py-3 text-muted-foreground">没有匹配的字段。</p>}
    </section>
}
