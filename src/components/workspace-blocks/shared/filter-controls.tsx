import { useId } from "react"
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
}: {
    controls: readonly WorkspaceControl[]
    filterOptions?: readonly import("@shared/schemas/workspace-results").FilterOption[]
    applied: ControlValues
    page?: boolean
    controlKeys?: ReadonlyMap<string, string>
    onApply: (values: ControlValues) => void
}) {
    const formId = useId()

    return (
        <form
            className={`flex flex-wrap items-end gap-3 px-4 py-3 ${page ? "" : "border-b"}`}
            onReset={(event) => {
                event.preventDefault()
                for (const field of Array.from(event.currentTarget.elements)) {
                    if (field instanceof HTMLInputElement || field instanceof HTMLSelectElement) field.value = ""
                }
                onApply({})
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
                onApply(Object.fromEntries(entries))
            }}
        >
            {/* Seed remounted fields from the query state. Keep unsent edits in the form until Apply. */}
            {controls.map((control, index) => (
                <FilterControl
                    key={controlKeys?.get(control.id) ?? control.id}
                    control={control}
                    values={filterOptions?.find(option => option.field === control.field)?.values}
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
        </form>
    )
}

function readValue(form: FormData, name: string) {
    const value = form.get(name)
    return typeof value === "string" && value !== "" ? value : undefined
}

function FilterControl({ control, initial, name, id, values }: {
    control: WorkspaceControl
    values?: string[]
    initial: ControlValues[string] | undefined
    name: string
    id: string
}) {
    if (control.operator === "range") {
        const bounds = typeof initial === "object" ? initial : undefined
        return (
            <fieldset className="grid min-w-0 grid-cols-2 gap-x-2 gap-y-1.5">
                <legend className="col-span-2 pb-1.5 text-xs font-medium">{control.label}</legend>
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

    return (
        <div className="grid min-w-0 gap-1.5">
            <Label htmlFor={id} className="text-xs">
                {control.label}
            </Label>
            {control.operator === "eq" && values?.length ? (
                <NativeSelect id={id} name={name} defaultValue={typeof initial === "string" ? initial : ""} className="min-w-24">
                    <NativeSelectOption value="">不限</NativeSelectOption>
                    {typeof initial === "string" && initial && !values.includes(initial) &&
                        <NativeSelectOption value={initial}>{initial}</NativeSelectOption>}
                    {values.map(value => <NativeSelectOption key={value} value={value}>{value}</NativeSelectOption>)}
                </NativeSelect>
            ) : control.valueType === "boolean" ? (
                <NativeSelect id={id} name={name} defaultValue={typeof initial === "boolean" ? String(initial) : ""} className="min-w-24">
                    <NativeSelectOption value="">不限</NativeSelectOption>
                    <NativeSelectOption value="true">是</NativeSelectOption>
                    <NativeSelectOption value="false">否</NativeSelectOption>
                </NativeSelect>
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
