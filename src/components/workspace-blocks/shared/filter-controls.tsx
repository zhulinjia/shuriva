import { filterLabel } from "./control-values"
import { useId, useState } from "react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import type { WorkspaceControl } from "@shared/schemas/workspace"
import type { Controls as ControlValues } from "./control-values"

export function WorkspaceFilterControls({
    controls,
    applied,
    onApply,
    page = false,
    controlKeys,
    filterOptions,
    controlLabels,
}: {
    controls: readonly WorkspaceControl[]
    filterOptions?: readonly import("@shared/schemas/workspace-results").FilterOption[]
    applied: ControlValues
    page?: boolean
    controlKeys?: ReadonlyMap<string, string>
    controlLabels?: ReadonlyMap<string, ReadonlyMap<string, string>>
    onApply: (values: ControlValues) => string | void
}) {
    const formId = useId()
    const [issue, report] = useState<string>()
    const [reset, setReset] = useState(0)

    return (
        <form
            className={`flex flex-wrap items-end gap-3 px-4 py-3 ${page ? "" : "border-b"}`}
            onReset={(event) => {
                event.preventDefault()
                setReset(current => current + 1)
                report(onApply({}) || undefined)
            }}
            onSubmit={(event) => {
                event.preventDefault()
                const form = new FormData(event.currentTarget)
                const entries: [string, ControlValues[string]][] = []
                controls.forEach((control, index) => {
                    const name = String(index)
                    if (control.operator === "range") {
                        const from = readValue(form, `${name}-from`)
                        const to = readValue(form, `${name}-to`)
                        if (from !== undefined || to !== undefined) entries.push([control.id, { from, to }])
                    } else {
                        const value = readValue(form, name)
                        if (value !== undefined) entries.push([control.id, control.valueType === "boolean" ? value === "true" : value])
                    }
                })
                report(onApply(Object.fromEntries(entries)) || undefined)
            }}
        >
            {/* Seed remounted fields from the query state. Keep unsent edits in the form until Apply. */}
            {controls.map((control, index) => (
                <FilterControl
                    key={`${reset}-${controlKeys?.get(control.id) ?? control.id}`}
                    control={control}
                    values={filterOptions?.find(option => option.field === control.field)?.values}
                    labels={controlLabels?.get(control.id)}
                    initial={Object.hasOwn(applied, control.id) ? applied[control.id] : undefined}
                    name={String(index)}
                    id={`${formId}-${index}`}
                />
            ))}
            <div className="flex shrink-0 gap-2">
                <Button type="submit" size="default" variant="outline">
                    {page ? "应用页面筛选" : "应用筛选"}
                </Button>
                <Button type="reset" size="default" variant="ghost">
                    {page ? "清空页面筛选" : "清空条件"}
                </Button>
            </div>
            {issue && <p role="alert" className="basis-full text-xs text-destructive">{issue}</p>}
        </form>
    )
}

function readValue(form: FormData, name: string) {
    const value = form.get(name)
    return typeof value === "string" && value !== "" ? value : undefined
}

function FilterControl({ control, initial, name, id, values, labels }: {
    control: WorkspaceControl
    values?: string[]
    labels?: ReadonlyMap<string, string>
    initial: ControlValues[string] | undefined
    name: string
    id: string
}) {
    const [manual, setManual] = useState(false)
    if (control.operator === "range") {
        const bounds = typeof initial === "object" ? initial : undefined
        return (
            <fieldset className="grid min-w-0 grid-cols-2 gap-x-2 gap-y-1.5">
                <legend className="col-span-2 pb-1.5 text-xs font-medium">{control.label}
                    {control.valueType === "date" && <span className="ml-1 text-muted-foreground"
                        title="按查询中的日期筛选。带时区的原始时间可能显示为相邻日期。">按查询日期</span>}
                </legend>
                <Input
                    name={`${name}-from`}
                    defaultValue={bounds?.from ?? ""}
                    aria-label={`${control.label}起始值`}
                    placeholder="起始值"
                    {...filterInputProps(control.valueType)}
                />
                <Input
                    name={`${name}-to`}
                    defaultValue={bounds?.to ?? ""}
                    aria-label={`${control.label}结束值`}
                    placeholder="结束值"
                    {...filterInputProps(control.valueType)}
                />
            </fieldset>
        )
    }

    const boolean = control.valueType === "boolean"
    const options = values?.length ? values : boolean ? ["true", "false"] : Array.from(labels?.keys() ?? [])
    const selected = initial != null && typeof initial !== "object" ? String(initial) : ""
    const label = (value: string) => filterLabel(labels, value)
    // A page can have only a subset of labels. Only an enum or boolean closes the list.
    const editable = !boolean && !values?.length
    const raw = editable && manual
    let other = id
    while (options.includes(other) || other === selected) other += "_"
    return (
        <div className="grid min-w-0 gap-1.5">
            <Label htmlFor={id} className="text-xs">
                {control.label}
            </Label>
            {control.operator === "eq" && (options.length > 0 || !!labels) ? (
                <div className="flex min-w-0 flex-wrap gap-2">
                    <NativeSelect id={id} name={raw ? undefined : name} defaultValue={selected} className="min-w-24 max-w-full"
                        onChange={event => setManual(event.target.value === other)}>
                        <NativeSelectOption value="">不限</NativeSelectOption>
                        {selected && !options.includes(selected) &&
                            <NativeSelectOption value={selected}>{label(selected)}</NativeSelectOption>}
                        {options.map(value => <NativeSelectOption key={value} value={value}>{label(value)}</NativeSelectOption>)}
                        {editable && <NativeSelectOption value={other}>输入其他原值</NativeSelectOption>}
                    </NativeSelect>
                    {raw && <Input name={name} aria-label={`${control.label}原值`} className="w-44 max-w-full"
                        {...filterInputProps(control.valueType)} />}
                </div>
            ) : (
                <Input
                    id={id}
                    name={name}
                    defaultValue={typeof initial === "string" || typeof initial === "number" ? initial : ""}
                    className="w-44 max-w-full"
                    {...filterInputProps(control.valueType)}
                />
            )}
        </div>
    )
}

function filterInputProps(type: WorkspaceControl["valueType"]) {
    switch (type) {
        case "date":
            return { type: "date" } as const
        case "integer":
            return { type: "text", inputMode: "numeric", maxLength: 40 } as const
        case "number":
            return { type: "text", inputMode: "decimal", maxLength: 128 } as const
        default:
            return { type: "text", maxLength: 4000 } as const
    }
}
