import type { ValueFormat } from "@shared/schemas/workspace-blocks/value-format"
import { formattedValue } from "./scalar"

export function WorkspaceMetricValue({ value, format }: { value: unknown; format?: ValueFormat }) {
    return <p className="p-5 text-3xl font-semibold">{formattedValue(value, format)}</p>
}
