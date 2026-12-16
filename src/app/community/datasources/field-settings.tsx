import { useState, type ReactNode } from "react"
import { overridesDefault, resolveField, type FieldAccess, type FieldDefault } from "@shared/schemas/source-access"
import type { DatasourceColumn } from "@shared/schemas/datasource-metadata"
import { Button } from "@/components/ui/button"
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from "@/components/ui/sheet"
import { addedPermissions, capabilities, chooseMode, fieldMode, presets, type FieldContext, type Mode } from "./field-permission-model"
import { selectStyle } from "./source-settings-types"

export function PolicyDrawer({ title, description, children, close, apply, disabled, version }: {
    title: string; description: string; children: ReactNode; close: () => void; apply: () => void; disabled?: boolean; version: string
}) {
    const [initial] = useState(version)
    const stale = version !== initial
    return <Sheet open onOpenChange={open => { if (!open) close() }}>
        <SheetContent className="gap-0 data-[side=right]:w-full data-[side=right]:sm:max-w-md">
            <SheetHeader className="border-b pr-12">
                <SheetTitle className="wrap-anywhere">{title}</SheetTitle>
                <SheetDescription className="text-xs leading-5">{description}</SheetDescription>
            </SheetHeader>
            <div className="min-h-0 flex-1 space-y-5 overflow-y-auto p-4">{children}</div>
            {stale && <p className="px-4 pb-2 text-warning" role="alert">配置已更新，请关闭后重新核对。</p>}
            <SheetFooter className="flex-row justify-end border-t">
                <Button variant="outline" onClick={close}>取消</Button>
                <Button disabled={disabled || stale} onClick={() => { if (!stale) apply() }}>应用</Button>
            </SheetFooter>
        </SheetContent>
    </Sheet>
}

export function PresetOptions({ inherit }: { inherit?: string }) {
    return <>
        {inherit && <option value="inherit">{inherit}</option>}
        {Object.entries(presets).map(([value, label]) => <option value={value} key={value}>{label}</option>)}
    </>
}

export function PolicyHelp({ mode }: { mode: FieldDefault }) {
    return <p className="text-xs leading-5 text-muted-foreground">{{
        standard: "可查看明细、筛选、排序和统计。仍须遵守表权限。",
        hidden: "仅初始隐藏，用户仍可在表格中打开这列并查看原值。",
        aggregate: "只允许受控统计，无法查看明细或极值。敏感信息建议禁止访问。",
        partial: "仅显示首尾字符，短文本和非文本全部遮盖。不能筛选、排序、统计、导出、写入或交给脚本。",
        full: "原值全部遮盖，不能筛选、排序、统计、导出、写入或交给脚本。",
        blocked: "禁止读取、统计和使用此字段。限制整表行数查询请关闭表读取。",
    }[mode]}</p>
}

const advanced = [
    ["read", "可读"], ["defaultVisible", "默认显示"], ["filter", "筛选"], ["sort", "排序"],
    ["aggregate", "聚合"], ["export", "导出"], ["script", "脚本"], ["write", "写入"],
] as const

export type EditingField = { column: DatasourceColumn; initial?: FieldAccess }
export function FieldSettings({ column, initial, context, close, apply, version }: EditingField & {
    version: string; context: FieldContext; close: () => void; apply: (field?: FieldAccess) => void
}) {
    const { name } = column
    const { columns, rule, available } = context
    const [draft, setDraft] = useState(initial)
    const mode = fieldMode(draft)
    const base = rule?.fieldDefault ?? "standard"
    const field = resolveField(base, name, draft)
    const previous = columns.get(name)
    const added = addedPermissions(resolveField(base, name, previous), field)
    const blocked = field?.visible === false
    const locked = !available || (column.generated && field?.read !== true && !!context.configured)
    const preview = locked ? [] : Object.entries(capabilities(rule, field)).filter(([, on]) => on).map(([label]) => label)
    function toggle(key: typeof advanced[number][0], checked: boolean) {
        // Materialize inherited restrictions before editing a single flag.
        setDraft({ name, ...field, ...(key === "read" && !checked && { script: false }), [key]: checked })
    }
    return <PolicyDrawer version={version} title={"字段设置 · " + name} description="应用到当前草稿，保存更改后生效。"
        close={close} apply={() => apply(draft)} disabled={draft === previous}>
        <div className="space-y-2">
            <label className="grid gap-2 font-medium">访问策略
                <select className={selectStyle} value={mode} onChange={e =>
                    setDraft(chooseMode(name, e.target.value as Exclude<Mode, "custom">, draft))}>
                    <PresetOptions inherit={"继承默认 · " + presets[base]} />
                    {mode === "custom" && <option value="custom" disabled>自定义</option>}
                </select>
            </label>
            {mode !== "custom" && <PolicyHelp mode={mode === "inherit" ? base : mode} />}
            {overridesDefault(draft) &&
                <Button variant="link" size="sm" className="h-auto p-0" onClick={() => setDraft(chooseMode(name, "inherit", draft))}>
                    恢复继承
                </Button>}
        </div>
        <fieldset className="grid grid-cols-2 gap-3 border-t pt-3">
            <legend className="pr-2 font-medium">高级权限</legend>
            {advanced.map(([key, label]) => {
                const disabled = blocked || (key === "read" && !!field?.mask) || (key !== "read" && (field?.read === false && key !== "aggregate" &&
                    !(key === "script" && field.aggregate) ||
                    !!field?.mask && key !== "defaultVisible"))
                const explicit = key === "aggregate" && field?.read === false || key === "read" && context.configured && column.generated
                return <label key={key} className="flex items-center gap-2 has-disabled:text-muted-foreground">
                    <input type="checkbox" className="size-4 accent-primary" aria-label={name + " " + label}
                        checked={!disabled && (explicit ? field?.[key] === true : field?.[key] !== false)}
                        disabled={disabled} onChange={e => toggle(key, e.target.checked)} />
                    {key === "write" ? "允许申请写入" : key === "script" && field?.read === false ? "统计结果脚本" : label}
                </label>
            })}
        </fieldset>
        <p className="text-xs leading-5 text-muted-foreground">
            {blocked ? "禁止访问时不能单独开启权限。" : field?.mask ? "脱敏字段只能展示。" :
                field?.read === false ? "关闭明细读取后，只能单独开启统计。" : "每次写入仍须单独授权。"}
        </p>
        <div className="space-y-1 border-t pt-3">
            <h4 className="font-medium">生效预览</h4>
            <p className="text-sm leading-6">{locked ? "表或生成列尚未授权，当前无法使用。" : preview.join("、") || "无可用权限"}</p>
            {column.generated && <p className="text-xs text-warning">生成列需明确授权读取，请先核实依赖字段。</p>}
            {!!added.length && <p role="status" className="text-xs leading-5 text-warning">新增字段权限　{added.join("、")}</p>}
        </div>
    </PolicyDrawer>
}
