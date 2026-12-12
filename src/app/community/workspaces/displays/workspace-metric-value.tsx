import { displayValue } from "../display-value"

export function WorkspaceMetricValue({ value }: { value: unknown }) {
    return <p className="p-5 text-3xl font-semibold">{displayValue(value)}</p>
}
