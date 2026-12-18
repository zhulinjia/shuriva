import { apiValuesSchema, type ApiCapability, type ApiInput, type ApiValues } from "@shared/schemas/api-source"

export type ApiRawValues = Record<string, string>

function scalar(input: ApiInput, value: string) {
    if (input.choices && !input.choices.includes(value)) throw Error()
    if (input.type === "string") return value
    if (input.type === "boolean") {
        if (value !== "true" && value !== "false") throw Error()
        return value === "true"
    }
    const number = Number(value)
    if (!value.trim() || !Number.isFinite(number) || input.type === "integer" && !Number.isSafeInteger(number)) throw Error()
    return number
}

export function parseInputs(inputs: ApiCapability["inputs"], values: ApiRawValues): ApiValues {
    const parsed: ApiValues = {}
    for (const item of inputs) {
        const value = values[item.key]
        if (value === undefined || value === "") {
            if (item.required) throw Error()
            continue
        }
        const result = item.list
            ? value.split("\n").filter(Boolean).map(v => scalar(item, v))
            : scalar(item, value)
        if (item.required && Array.isArray(result) && !result.length) throw Error()
        parsed[item.key] = result
    }
    return apiValuesSchema.parse(parsed)
}
