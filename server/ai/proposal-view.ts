import { contracts, contractSection } from "./schemas/capability-contracts.js"
import { diagnosticFields } from "./schemas/diagnostic-fields.js"
import { proposalControlSchema } from "./schemas/control-intent.js"
import { chartTypeNames, chartSeriesSchema, chartTimeSchema } from "../../shared/schemas/workspace-blocks/chart.js"
import { layoutContainerSchema } from "../../shared/schemas/workspace-blocks/layout.js"
import { tableColumnsSchema } from "../../shared/schemas/workspace-blocks/table.js"
import type { Call } from "./turn-state.js"
import type { Feedback } from "./validation-feedback.js"

type Path = Feedback["path"]

function object(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === "object" && !Array.isArray(value)
}

// Traverse only structural paths produced by a validator or by the inspection
// index. No records, SQL parameters, runtime values, or script bodies.
const opaque = new Set(["*", "__proto__", "constructor", "prototype", "parameters", "defaultValue", "inputs",
    "filters", "display", "script", "rules", "dictionary", "apiActions", "actions", "subview", "transforms", "form"])

export function atLocation(value: unknown, path: Path) {
    for (const part of path) {
        if (opaque.has(String(part)) || !value || typeof value !== "object" || !Object.hasOwn(value, part) ||
            Array.isArray(value) !== (typeof part === "number")) return
        value = Reflect.get(value, part)
    }
    return value
}

export function entryContract(group: string | number | undefined, entry: unknown) {
    if (group === "queries") return "query"
    if (group === "layout") return "layout"
    if (group !== "components" && group !== "operations" || !object(entry) || typeof entry.type !== "string") return
    const contract = (group === "components" ? "component." : "operation.") + entry.type
    return contracts.has(contract) ? contract : undefined
}

function related(args: Call["args"], path: Path) {
    const [root, collection, index] = path
    if (root !== "candidate") return
    const layout = collection === "layout"
    if (!layout && typeof index !== "number") return
    const contract = entryContract(collection, atLocation(args, path.slice(0, 3)))
    if (!contract) return
    const section = contractSection(contract, path.slice(layout ? 2 : 3))
    return { contract, ...(section && { section }) }
}

const { align, pin, width, wrap, hidden, order } = tableColumnsSchema.element.shape
const { direction, gap, basis, weight, height, align: layoutAlign } = layoutContainerSchema.out.shape
const { axis, mark } = chartSeriesSchema.shape
const { fill, unit } = chartTimeSchema.shape
const { operator } = proposalControlSchema.shape
const technical = { align, pin, width, wrap, hidden, order, axis, mark, fill, unit, operator }
const layoutSettings = { direction, gap, basis, weight, height, align: layoutAlign, wrap }

// Never reflect arbitrary strings, object keys, IDs, threshold values, field
// references or labels. Technical scalar settings have their own validators.
export function structure(value: unknown) {
    if (value === undefined) return { kind: "missing" }
    if (Array.isArray(value)) return { kind: "array", count: value.length }
    if (!object(value)) return { kind: value === null ? "null" : typeof value }
    const properties = Object.keys(value).filter(name => diagnosticFields.names.has(name))
    const settings: Record<string, unknown> = {}
    const layout = value.type === "container" || value.type === "component" || value.type === "panel"
    if (layout) settings.type = value.type
    for (const [name, schema] of Object.entries(layout ? layoutSettings : technical)) {
        if (!Object.hasOwn(value, name)) continue
        const parsed = schema.safeParse(value[name])
        if (parsed.success) settings[name] = parsed.data
    }
    if (typeof value.chartType === "string" && Object.hasOwn(chartTypeNames, value.chartType)) settings.chartType = value.chartType
    return { kind: "object", properties, ...(Object.keys(settings).length && { settings }) }
}

// For unrecognized properties, name only fixed technical vocabulary. A
// supplied key can itself contain a row value, private label or instruction.
export function proposalFeedback(args: Call["args"], issue: Feedback) {
    const path = diagnosticFields.pathOf(issue.path)
    const knowledge = related(args, path)
    if (path.length !== issue.path.length || path[0] !== "candidate" || path.some(name => opaque.has(String(name)))) return { knowledge }
    const { allowedProperties, unknownCount } = issue
    const raw = atLocation(args, path)
    // Protected bindings may be restored by the server. Never advertise
    // out-of-scope capabilities through structural rejection diagnostics.
    const node = object(raw) && allowedProperties && unknownCount
        ? Object.fromEntries(Object.entries(raw).filter(([key]) => !opaque.has(key) || allowedProperties.includes(key)))
        : raw
    const misplaced = allowedProperties && unknownCount && object(node)
        ? Object.keys(node).filter(name => (diagnosticFields.names.has(name) || name === "placeholder") && !allowedProperties.includes(name))
        : undefined
    const provided = structure(node)
    const owner = typeof path.at(-1) === "string" && path.length > 2 && !object(node)
        ? structure(atLocation(args, path.slice(0, -1))) : undefined
    return { knowledge, provided, ...(owner?.kind === "object" && { owner }),
        ...(misplaced?.length && { unsupportedProperties: misplaced }) }
}
