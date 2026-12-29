import { asSchema, jsonSchema, type ToolSet } from "ai"
import type { Delivery } from "./schemas/delivery.js"
import type { proposeSqlSchema } from "./schemas/workspace-tool-input.js"
import type { Call } from "./turn-state.js"

export function isWorkspaceGoal(goal?: Delivery["goal"]) {
    return goal === "create" || goal === "edit"
}

type SqlDestination = (typeof proposeSqlSchema.shape.destination.options)[number]
const sqlHelp = {
    query: "独立 SELECT 用 query",
    create: "新建单表列表用 create",
    mutation: "待用户预检确认的写入用 mutation",
} satisfies Record<SqlDestination, string>

export function sqlDestinationHelp(modes: SqlDestination[]) {
    return modes.map(mode => sqlHelp[mode]).join("，") + "。"
}

function sqlDestination({ goal }: Delivery): SqlDestination | undefined {
    if (goal === "query" || goal === "mutation" || goal === "create") return goal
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
    const inputSchema = jsonSchema({ ...schema, properties: { ...schema.properties, destination } })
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
    if (tool === "plan_workspace" || tool === "propose_workspace" || tool === "plan_transform" ||
        tool === "query_dataset" || tool === "apply_field_dictionary" || tool === "inspect_field") {
        return isWorkspaceGoal(goal) ? undefined : "tool"
    }
}

// Only narrow an already authorized per-step catalog. Never add tools.
export function filterByGoal(offered: ToolSet, delivery: Delivery, revisable = false) {
    // Discovery may lead to a workspace proposal. The call itself must declare
    // the new goal and pass checkDestination against that declaration.
    const exploring = revisable && (delivery.goal === "answer" || delivery.goal === "query")
    const excluded = new Set<string>()
    for (const tool of Object.keys(offered)) {
        if (tool === "propose_sql") {
            const target = sqlDestination(delivery)
            const projected = projectSql(offered[tool]!, exploring ? ["query", "create"] : target ? [target] : [])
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
