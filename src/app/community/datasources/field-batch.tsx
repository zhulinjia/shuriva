import { useState } from "react"
import { resolveField, type FieldAccess, type FieldDefault } from "@shared/schemas/source-access"
import type { DatasourceColumn } from "@shared/schemas/datasource-metadata"
import { addedPermissions, chooseMode, type FieldContext } from "./field-permission-model"
import { PolicyDrawer, PolicyHelp, PresetOptions } from "./field-settings"
import { selectStyle } from "./source-settings-types"

type Operation = FieldDefault | "inherit" | "denyWrite" | "enableAi" | "disableAi"

export function FieldBatch({ context, version, fields, sensitive, set, setAi, close }: {
    context: FieldContext; version: string; fields: DatasourceColumn[]; sensitive: boolean
    set: (changes: Map<string, FieldAccess | undefined>) => void
    setAi: (names: string[], allow: boolean) => void
    close: () => void
}) {
    const [mode, setMode] = useState<Operation>(sensitive ? "blocked" : "denyWrite")
    const [chosen, setChosen] = useState(() => new Set(sensitive ? fields.map(c => c.name) : []))
    const { columns, rule, inspect } = context
    const ai = mode === "enableAi" || mode === "disableAi"
    const eligible = (column: DatasourceColumn) => !ai || inspect(column).aiEligible
    const targets = fields.filter(eligible)
    const selected = targets.filter(c => chosen.has(c.name))
    const changes = new Map<string, FieldAccess | undefined>()
    const grants: string[] = []
    const overrides: string[] = []
    if (!ai) for (const column of selected) {
        const { name } = column
        const previous = columns.get(name)
        const next = mode === "denyWrite" ? { ...previous, name, write: false } : chooseMode(name, mode, previous)
        changes.set(name, next)
        const added = addedPermissions(inspect(column).field, resolveField(rule?.fieldDefault, name, next))
        if (column.generated && next?.visible !== false && next?.read === true && previous?.read !== true) added.push("生成列读取")
        if (added.length) grants.push(name + " · " + added.join("、"))
        if (previous && mode !== "denyWrite") overrides.push(name)
    }
    function apply() {
        if (ai) setAi(selected.map(c => c.name), mode === "enableAi")
        else set(changes)
        close()
    }
    return <PolicyDrawer version={version} title="批量设置" description="仅修改本次勾选的字段。应用后仍需保存更改。"
        close={close} apply={apply} disabled={!selected.length}>
        <div className="space-y-2">
            <label className="grid gap-2 font-medium">批量操作
                <select className={selectStyle} value={mode} onChange={e => setMode(e.target.value as Operation)}>
                    <option value="denyWrite">禁止申请写入</option>
                    <option value="disableAi">不向 AI 提供</option>
                    <option value="enableAi">向 AI 提供结构</option>
                    <PresetOptions inherit="恢复继承" />
                </select>
            </label>
            {ai ? <p className="text-xs text-muted-foreground">仅限表和字段已授权的结构，不发送记录。受限字段不可选择。</p>
                : mode === "denyWrite" ? <p className="text-xs text-muted-foreground">保留其余权限，禁止新增或更新这些字段。</p>
                : <PolicyHelp mode={mode === "inherit" ? rule?.fieldDefault ?? "standard" : mode} />}
        </div>
        <fieldset className="divide-y">
            <label className="flex min-h-9 items-center gap-2">
                <input type="checkbox" className="size-4 accent-primary" checked={!!targets.length && selected.length === targets.length}
                    disabled={!targets.length} onChange={e => setChosen(new Set(e.target.checked ? targets.map(c => c.name) : []))} />
                全选当前结果（{selected.length}/{targets.length}）
            </label>
            <div className="max-h-[40dvh] overflow-auto">
                {fields.map(column => <label key={column.name} className="flex min-h-9 items-center gap-2 py-1 has-disabled:text-muted-foreground">
                    <input type="checkbox" aria-label={"选择 " + column.name} className="size-4 shrink-0 accent-primary"
                        checked={eligible(column) && chosen.has(column.name)} disabled={!eligible(column)}
                        onChange={e => {
                            const next = new Set(chosen)
                            if (e.target.checked) next.add(column.name)
                            else next.delete(column.name)
                            setChosen(next)
                        }} />
                    <span className="wrap-anywhere">{column.name}</span>
                </label>)}
            </div>
        </fieldset>
        {!!overrides.length && <p className="text-sm wrap-anywhere">将替换已有字段策略，保留独立的 AI 和禁写设置。涉及 {overrides.join("、")}。</p>}
        {!!grants.length && <div className="text-sm leading-6 text-warning wrap-anywhere">
            <h4 className="font-medium">新增字段权限</h4>
            {grants.map(item => <p key={item}>{item}</p>)}
        </div>}
    </PolicyDrawer>
}
