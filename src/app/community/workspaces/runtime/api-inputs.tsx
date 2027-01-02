import { useState } from "react"
import type { ApiCapability, ApiValues } from "@shared/schemas/api-source"
import { parseInputs, type ApiRawValues } from "./api-values"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { NativeSelect } from "@/components/ui/native-select"
import { Textarea } from "@/components/ui/textarea"

export function ApiInputFields({ inputs, values, change }: {
    inputs: ApiCapability["inputs"]; values: ApiRawValues; change: (next: ApiRawValues) => void
}) {
    return inputs.map(input => {
        const { key, type, required } = input
        const options = input.choices ?? (type === "boolean" ? ["true", "false"] : undefined)
        const props = { value: values[key] ?? "", required, autoComplete: "off",
            onChange: (event: { target: { value: string } }) => change({ ...values, [key]: event.target.value }) }
        return <label key={key} className="grid min-w-0 flex-[1_1_9rem] gap-1 text-xs wrap-anywhere">
            {input.label || key}{required ? "（必填）" : ""}
            {input.list ? <Textarea {...props} placeholder={options?.length ? "每行一个，可选 " + options.join("、") : "每行一个值"}
                className="min-h-14 max-h-36" /> : options ? (
                <NativeSelect {...props} className="w-full">
                    <option value="">{required ? "请选择" : "不指定"}</option>
                    {options.map(value => <option key={value} value={value}>
                        {type === "boolean" ? value === "true" ? "是" : "否" : value}
                    </option>)}
                </NativeSelect>
            ) : <Input {...props} maxLength={4000} type={type === "string" ? "text" : "number"}
                step={type === "integer" ? 1 : "any"} placeholder={type === "string" ? "输入文本" : type === "integer" ? "输入整数" : "输入数值"} />}
        </label>
    })
}

export function ApiQueryForm({ inputs, busy, applied, showSubmit, submit, edited, values, change }: {
    inputs: ApiCapability["inputs"]; busy: boolean; applied: boolean; showSubmit: boolean
    values: ApiRawValues; change: (next: ApiRawValues) => void
    submit: (values: ApiValues) => void; edited: (next: ApiRawValues) => void
}) {
    const [invalid, setInvalid] = useState(false)
    return <form className="grid min-w-0 gap-2" autoComplete="off" onSubmit={event => {
        event.preventDefault()
        if (busy || !showSubmit) return
        let parsed: ApiValues
        try { parsed = parseInputs(inputs, values) }
        catch { return setInvalid(true) }
        submit(parsed)
    }}>
        <fieldset className="flex min-w-0 flex-wrap items-end gap-2" disabled={busy}>
            <ApiInputFields inputs={inputs} values={values} change={next => { edited(next); setInvalid(false); change(next) }} />
            {showSubmit && <Button type="submit" size="sm">{applied ? "重新读取" : "读取数据"}</Button>}
        </fieldset>
        {invalid && <p role="alert" className="text-xs text-destructive">请检查必填参数、值的类型和列表长度。</p>}
    </form>
}
