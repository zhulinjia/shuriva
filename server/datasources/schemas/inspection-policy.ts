import { z } from "zod"
import { ModelConfigError } from "../../config/model-limits.js"
import type { InspectionTarget } from "../inspect-field.js"

const identifier = z.string().min(1).max(255)
const fields = z.array(z.strictObject({ sourceId: z.uuid(), table: identifier, field: identifier }))
type Field = Pick<InspectionTarget, "id" | "table" | "field">
const key = ({ id, table, field }: Field) => JSON.stringify([id, table, field])

// Both policies are conjunctive with the current field grant. Extending the
// complete-set limit never authorizes releasing representative samples.
function readFields(env: NodeJS.ProcessEnv, name: "SHURIVA_AI_EXTENDED_FIELDS" | "SHURIVA_AI_SAMPLE_FIELDS") {
    const raw = env[name]
    const allowed = new Set<string>()
    if (raw?.trim()) {
        try {
            for (const { sourceId: id, table, field } of fields.parse(JSON.parse(raw))) allowed.add(key({ id, table, field }))
        } catch {
            throw new ModelConfigError(name + " 必须为包含 sourceId、table 和 field 的 JSON 数组。")
        }
    }
    return (target: Field) => allowed.has(key(target))
}

export function readExtendedFields(env: NodeJS.ProcessEnv = process.env) {
    return readFields(env, "SHURIVA_AI_EXTENDED_FIELDS")
}

export function readSampleFields(env: NodeJS.ProcessEnv = process.env) {
    return readFields(env, "SHURIVA_AI_SAMPLE_FIELDS")
}
