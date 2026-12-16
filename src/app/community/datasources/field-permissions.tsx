import { useState } from "react"
import { Ellipsis, Search, SlidersHorizontal } from "lucide-react"
import { resolveField, type FieldAccess } from "@shared/schemas/source-access"
import { sensitiveName } from "@shared/source-sensitivity"
import type { DatasourceColumn } from "@shared/schemas/datasource-metadata"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { FieldBatch } from "./field-batch"
import { FieldDefaults } from "./field-defaults"
import { addedPermissions, changeFieldAi, changeFields, chooseMode, fieldMode, presets, type FieldContext, type Mode } from "./field-permission-model"
import { FieldSettings, PresetOptions, type EditingField } from "./field-settings"
import { selectStyle, type TableSettings } from "./source-settings-types"

export function FieldPermissions({ context, version, ...settings }: TableSettings & { context: FieldContext; version: string }) {
    const { table, change } = settings
    const { columns, rule, inspect } = context
    const [search, setSearch] = useState("")
    const [filter, setFilter] = useState("全部")
    const [editing, setEditing] = useState<EditingField>()
    const [batch, setBatch] = useState<"select" | "sensitive">()
    const [defaults, setDefaults] = useState(false)
    const term = search.trim().toLowerCase()
    const matches = table.columns.filter(c => c.name.toLowerCase().includes(term))
    const sensitive = matches.filter(c => sensitiveName(c.name))
    const fields = filter === "疑似敏感" ? sensitive : filter === "已自定义" ? matches.filter(c => columns.has(c.name) || context.excluded.has(c.name)) : matches
    const base = rule?.fieldDefault ?? "standard"
    function setAi(names: string[], allow: boolean) {
        change(value => changeFieldAi(value, table.name, names, allow))
    }
    function set(changes: Map<string, FieldAccess | undefined>) {
        change(value => ({ ...value, access: changeFields(value.access, table.name, changes) }))
    }
    function select(column: DatasourceColumn, mode: Mode) {
        const { name } = column
        const previous = columns.get(name)
        const initial = mode === "custom" ? previous : chooseMode(name, mode, previous)
        const before = resolveField(base, name, previous)
        const after = resolveField(base, name, initial)
        if (mode === "custom" || fieldMode(previous) === "custom" || column.generated || addedPermissions(before, after).length) {
            setEditing({ column, initial })
        } else set(new Map([[name, initial]]))
    }
    return <div className="min-w-0">
        <div className="flex flex-wrap items-center justify-between gap-1 px-3 pt-2">
            <h4 className="text-sm font-medium">字段权限<span className="ml-3 text-xs font-normal text-muted-foreground">
                默认 · {presets[base]}</span></h4>
            <div className="flex flex-wrap items-center gap-1">
                <Button size="sm" variant="ghost" onClick={() => setDefaults(true)}><SlidersHorizontal />管理默认策略</Button>
                <Button size="sm" variant="outline" disabled={!fields.length} onClick={() => setBatch("select")}>批量设置</Button>
            </div>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
            <div className="relative min-w-36 flex-1 @min-[580px]:max-w-56">
                <Search className="absolute top-2 left-2.5 size-4 text-muted-foreground" aria-hidden />
                <Input type="search" className="pl-8" value={search} aria-label="筛选权限字段" placeholder="搜索字段"
                    onChange={e => setSearch(e.target.value)} />
            </div>
            <div className="flex items-center gap-0.5 rounded-md bg-muted p-0.5">
                {["全部", "已自定义", "疑似敏感"].map(option =>
                    <button key={option} type="button" aria-pressed={filter === option} onClick={() => setFilter(option)}
                        className="rounded px-2 py-1 text-xs text-muted-foreground hover:text-foreground aria-pressed:bg-card aria-pressed:text-foreground aria-pressed:shadow-xs">
                        {option}{option === "疑似敏感" && " " + sensitive.length}
                    </button>)}
            </div>
        </div>
        {filter === "疑似敏感" && !!fields.length && <div className="flex flex-wrap items-center justify-between gap-2 border-t bg-warning-soft px-3 py-2 text-xs">
            <span>仅根据字段名称标记。建议禁止访问无业务用途的敏感字段。</span>
            <Button size="sm" variant="outline" onClick={() => setBatch("sensitive")}>批量禁止访问</Button>
        </div>}
        <table aria-label="字段权限" className="w-full table-fixed text-left text-sm">
            <thead className="sticky top-0 z-10 bg-muted text-xs"><tr>
                <th className="px-3 py-2 font-medium">字段</th>
                <th className="w-28 px-1 font-medium @min-[520px]:w-[35%]">访问策略</th>
                <th className="w-14 text-center font-medium @min-[520px]:w-24">AI 使用</th>
                <th className="w-10 text-center font-medium @min-[520px]:w-16">操作</th>
            </tr></thead>
            <tbody className="divide-y">
                {fields.map(column => {
                    const { name } = column
                    const raw = columns.get(name)
                    const { aiEligible, ai } = inspect(column)
                    const mode = fieldMode(raw)
                    return <tr key={name} className="hover:bg-muted/30">
                        <th scope="row" className="px-3 py-2 text-label font-medium wrap-anywhere">
                            {name}
                            {sensitiveName(name) && <span className="ml-1 inline-block rounded bg-warning-soft px-1 text-xs text-warning">疑似敏感</span>}
                            {column.generated && <span className="ml-1 inline-block text-xs text-muted-foreground">生成列</span>}
                            {raw?.write === false && mode === "inherit" && <span className="ml-1 inline-block text-xs text-muted-foreground">禁写</span>}
                        </th>
                        <td className="px-1 py-1.5">
                            <select aria-label={name + " 访问策略"} className={selectStyle + " w-full max-w-44 text-label " +
                                (mode === "inherit" ? "border-transparent bg-transparent text-muted-foreground hover:border-input" : "")}
                                value={mode} onChange={e => select(column, e.target.value as Mode)}>
                                <PresetOptions inherit="继承默认" />
                                <option value="custom">自定义</option>
                            </select>
                        </td>
                        <td className="text-center">
                            <label className="flex min-h-9 items-center justify-center" title={aiEligible ? "允许 AI 使用字段结构" : "受表或字段权限限制"}>
                                <input type="checkbox" className="size-4 accent-primary" aria-label={name + " AI"}
                                    disabled={!aiEligible} checked={ai}
                                    onChange={e => setAi([name], e.target.checked)} />
                            </label>
                        </td>
                        <td className="text-center">
                            <Button size="icon-sm" variant="ghost" title="字段设置" aria-label={name + " 字段设置"}
                                onClick={() => setEditing({ column, initial: raw })}><Ellipsis /></Button>
                        </td>
                    </tr>
                })}
            </tbody>
        </table>
        {!fields.length && <p className="p-4 text-center text-sm text-muted-foreground">没有匹配的字段</p>}
        {editing && <FieldSettings version={version} {...editing} context={context} close={() => setEditing(undefined)}
            apply={value => { set(new Map([[editing.column.name, value]])); setEditing(undefined) }} />}
        {batch && <FieldBatch version={version} context={context} fields={fields} sensitive={batch === "sensitive"}
            close={() => setBatch(undefined)} set={set} setAi={setAi} />}
        {defaults && <FieldDefaults version={version} {...settings} close={() => setDefaults(false)} />}
    </div>
}
