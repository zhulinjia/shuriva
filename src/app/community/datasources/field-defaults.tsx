import { useState } from "react"
import { hasAccessPolicy, overridesDefault, type FieldDefault } from "@shared/schemas/source-access"
import type { TableSettings } from "./source-settings-types"
import { selectStyle } from "./source-settings-types"
import { changeTable, presets } from "./field-permission-model"
import { PolicyDrawer, PolicyHelp, PresetOptions } from "./field-settings"

export function FieldDefaults({ preferences, table, change, current, close, version }: TableSettings & { version: string; close: () => void }) {
    const { access } = preferences
    const original = access?.tables.find(t => t.name === table.name)?.fieldDefault
    const prior = access?.fieldDefault ?? "standard"
    const [source, setSource] = useState(prior)
    const [local, setLocal] = useState<FieldDefault | "inherit">(original ?? "inherit")
    const next = local === "inherit" ? undefined : local
    const updated = source !== prior || next !== original
    const overrides = new Map(access?.tables.map(t => [t.name, t]))
    const retained: string[] = []
    let affected = 0
    for (const item of current.tables) {
        const rule = overrides.get(item.name)
        const after = item.name === table.name ? next : rule?.fieldDefault
        if (item.name !== table.name && (source === prior || after)) continue
        const exceptions = rule?.columns?.filter(overridesDefault) ?? []
        if ((after ?? source) !== (rule?.fieldDefault ?? prior)) affected += item.columns.length - exceptions.length
        if (exceptions.length) retained.push(item.name + " · " + exceptions.map(c => c.name).join("、"))
    }
    const otherTables = access?.tables.filter(t => t.name !== table.name && t.fieldDefault).map(t => t.name) ?? []
    function apply() {
        change(value => {
            const access = next === original ? value.access : changeTable(value.access, table.name, { fieldDefault: next })
            return { ...value, access: { tables: [], ...access, fieldDefault: source === prior ? access?.fieldDefault : source } }
        })
        close()
    }
    return <PolicyDrawer version={version} title="管理默认策略" description="字段优先使用单独设置，其次跟随表，最后跟随数据源。"
        close={close} apply={apply} disabled={!updated}>
        <div className="space-y-2">
            <label className="grid gap-2 font-medium wrap-anywhere">当前表 · {table.name}
                <select aria-label="表默认策略" className={selectStyle} value={local}
                    onChange={e => setLocal(e.target.value as typeof local)}>
                    <PresetOptions inherit={"继承数据源 · " + presets[source]} />
                </select>
            </label>
            <PolicyHelp mode={next ?? source} />
        </div>
        <div className="space-y-2 border-t pt-4">
            <label className="grid gap-2 font-medium">数据源默认策略
                <select className={selectStyle} value={source} onChange={e => setSource(e.target.value as FieldDefault)}>
                    <PresetOptions />
                </select>
            </label>
            <PolicyHelp mode={source} />
            <p className="text-xs leading-5 text-muted-foreground">影响整个数据源中继承此设置的表，包括以后新增的表。</p>
        </div>
        <section className="space-y-2 border-t pt-4 text-sm leading-6 wrap-anywhere">
            <h4 className="font-medium">影响范围</h4>
            <p role="status">当前结构中有 {Math.max(0, affected)} 个字段的默认策略会改变。新增字段自动继承。</p>
            {!!retained.length && <div className="text-warning">
                <p>以下已有例外保持原权限，仍可能读取明细。</p>
                {retained.map(line => <p key={line}>{line}</p>)}
            </div>}
            {source !== prior && !!otherTables.length && <p>保留独立策略的表　{otherTables.join("、")}</p>}
            {!hasAccessPolicy(access) && <p className="text-xs text-muted-foreground">首次配置后，视图和生成列需明确授权，分区父表暂停读取。</p>}
            {current.warnings.length > 0 && <p className="text-warning">结构不完整，未列出的表和字段也会继承策略。</p>}
        </section>
    </PolicyDrawer>
}
