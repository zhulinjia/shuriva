import { asSchema, jsonSchema, type JSONSchema7, type ToolSet } from "ai"
import type { Delivery } from "./schemas/delivery.js"
import type { proposeSqlSchema } from "./schemas/workspace-tool-input.js"
import type { Call } from "./turn-state.js"

export function isWorkspaceGoal(goal?: Delivery["goal"]) {
    return goal === "create" || goal === "edit"
}

type SqlDestination = (typeof proposeSqlSchema.shape.destination.options)[number]
const sqlHelp = {
    query: "独立 SELECT 用 query",
    mutation: "待用户预检确认的写入用 mutation",
} satisfies Record<SqlDestination, string>

export function sqlDestinationHelp(modes: SqlDestination[]) {
    return modes.map(mode => sqlHelp[mode]).join("，") + "。"
}

function sqlDestination({ goal }: Delivery): SqlDestination | undefined {
    if (goal === "query" || goal === "mutation") return goal
}

export function exploringGoal(goal?: Delivery["goal"]) {
    return goal === "query"
}

function choices(schema?: JSONSchema7 | boolean) {
    if (typeof schema !== "object") return
    const values = (schema.enum ?? [schema.const]).filter((v): v is string => typeof v === "string")
    return values.length ? values : undefined
}

// Use the trusted, already filtered declarations. Prompt content cannot
// change the offered modes or destinations, including during a revision.
export function toolScope(catalog: readonly { name: string; parameters: JSONSchema7 }[]) {
    const fields = (name: string) => catalog.find(tool => tool.name === name)?.parameters.properties
    const properties = fields("propose_workspace")
    const operation = properties?.operations
    const modes = operation && typeof operation === "object" && operation.maxItems === 1 ? ["count"] : properties && ["create", "operations", "replace"].filter(key => Object.hasOwn(properties, key))
    const destinations = choices(fields("propose_sql")?.destination)
    return { modes, destinations }
}

// Intersect with the registered source/target contract. Leave that contract
// untouched for other turns and for validation by WorkspaceTools.execute.
function projectSql(tool: ToolSet[string], targets: SqlDestination[]) {
    const schema = asSchema(tool.inputSchema).jsonSchema
    if ("then" in schema) return
    const original = schema.properties?.destination
    if (!original || typeof original !== "object") return
    const allowed = targets.filter(target => original.enum?.includes(target) || original.const === target)
    if (!allowed.length) return
    const destination = { ...original, enum: allowed, description: sqlDestinationHelp(allowed) }
    const properties: NonNullable<JSONSchema7["properties"]> = { ...schema.properties, destination }
    if (allowed.length === 1 && allowed[0] === "mutation") {
        delete properties.parameters
        if (typeof properties.sql === "object") properties.sql = { ...properties.sql,
            description: "单条 INSERT、UPDATE 或 DELETE。仅用字面量，不接受 parameters。" }
    }
    const inputSchema = jsonSchema({ ...schema, properties })
    const description = allowed.includes("mutation") ? "仅用户明确要求时提交单条写入提案。文件除外，须另行预检确认。"
        : "只提交原生 SELECT 或 WITH。显式列名和唯一别名。"
    return { inputSchema, description, strict: tool.strict }
}

// Omitted arguments mean we are projecting the tool set. Execution must also
// check the chosen destination and scope, including on the declaring call.
export function goalConflict(delivery: Delivery | undefined, tool: string, args?: Call["args"]) {
    const goal = delivery?.goal
    if (tool === "inspect_field" && args?.correction && typeof args.correction === "object" &&
        "scope" in args.correction && args.correction.scope === "source") {
        return goal === "dictionary" ? undefined : "source"
    }
    if (!delivery) return
    if (tool === "propose_sql") {
        const allowed = sqlDestination(delivery)
        return allowed && (!args || args.destination === allowed) ? undefined : "tool"
    }
    if (tool === "inspect_field" && !args && goal === "dictionary") return
    if (tool === "propose_workspace" || tool === "check_workspace" || tool === "plan_transform" ||
        tool === "apply_field_dictionary" || tool === "inspect_field") {
        return isWorkspaceGoal(goal) ? undefined : "tool"
    }
}

// Only narrow an already authorized per-step catalog. Never add tools.
export function filterByGoal(offered: ToolSet, delivery: Delivery, revisable = false) {
    const exploring = revisable && exploringGoal(delivery.goal)
    const excluded = new Set<string>()
    for (const tool of Object.keys(offered)) {
        if (tool === "propose_sql") {
            const target = sqlDestination(delivery)
            const projected = projectSql(offered[tool]!, exploring ? ["query"] : target ? [target] : [])
            if (projected) {
                offered[tool] = projected
                continue
            }
        } else if (exploring || !goalConflict(delivery, tool)) continue
        excluded.add(tool)
        delete offered[tool]
    }
    return excluded
}
