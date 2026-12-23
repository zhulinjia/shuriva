import { createHash } from "node:crypto"
import { assertReachable } from "../../shared/display-plan/edit.js"
import type { DisplayCondition } from "../../shared/schemas/workspace-blocks/display-plan.js"
import type { WorkspaceDocument, WorkspaceQuery } from "../../shared/schemas/workspace.js"
import type { DatasourceEngine } from "../../shared/schemas/datasource.js"
import { datasourceFieldType } from "../datasources/field-capabilities.js"
import type { resolveQueryTable } from "../datasources/query.js"
import { ServiceError } from "../errors.js"

type InteractiveTable = Extract<WorkspaceDocument["components"][number], { type: "table" }>
type Projection = ReturnType<typeof resolveQueryTable>
export type DisplayBindingMode = "draft" | "write" | "stored"

function needsText(condition: DisplayCondition): boolean {
    return "items" in condition ? condition.items.some(needsText) : condition.op !== "isEmpty"
}

// Presentation follows the actual projection. A user relation can retain its public
// id after its destination or key mapping changes, and an aggregate can reuse an alias.
export function columnOrigin(query: WorkspaceQuery, field: string, { inputTable, relation }: Projection) {
    if (query.sql) return [field, "sql", createHash("sha256").update(query.sql).digest("hex")]
    const aggregate = query.aggregates?.find((item) => item.as === field)
    if (aggregate?.fn === "countRows") return [field, aggregate.fn]
    const bucket = query.timeBucket?.as === field ? query.timeBucket : undefined
    const input = aggregate?.field ?? bucket?.field ?? field
    const lookup = query.lookup?.fields.find((item) => item.as === input)
    const inputType = inputTable.columns.find((item) => item.name === input)?.type
    const mapping = lookup && relation && [
        relation.id, relation.fromTable, relation.toTable, relation.mappings.map(({ from, to }) => [from, to]), lookup.field,
    ]
    return [field, aggregate?.fn, bucket?.unit, input, inputType, mapping]
}

export function validateDisplayBinding(
    component: InteractiveTable, query: WorkspaceQuery, engine: DatasourceEngine, projection: Projection, mode: DisplayBindingMode,
) {
    for (const { field, displayPlan: plan } of component.columns ?? []) {
        if (!plan) continue
        const column = projection.outputTable.columns.find((item) => item.name === field)
        if (!column || (plan.rules.some((rule) => needsText(rule.when)) && datasourceFieldType(column.type, engine) !== "text")) {
            throw new ServiceError("invalid_input", "请检查列显示规则绑定的查询输出，文本条件只能用于文本列。", "workspace_display_type")
        }
        try {
            assertReachable(plan)
        } catch (error) {
            throw new ServiceError("invalid_input", error instanceof Error ? error.message : "请检查列显示规则顺序。", "workspace_display_overlap")
        }
        const dimensions = query.aggregates?.some((item) => item.as === field)
            ? query.groupBy?.map((key) => columnOrigin(query, key, projection)) : undefined
        const fingerprint = createHash("sha256").update(JSON.stringify([
            component.id, component.rowsFrom?.componentId, component.rowsFrom?.mappingFingerprint,
            query.id, engine, query.datasourceId, query.table, column.type, columnOrigin(query, field, projection), dimensions,
        ])).digest("base64url")
        if (plan.bindingFingerprint ? plan.bindingFingerprint !== fingerprint : mode === "stored") {
            throw new ServiceError("invalid_input", "此列的数据来源已变化，请移除旧显示规则后重新绑定。", "workspace_display_binding")
        }
        if (mode === "write") plan.bindingFingerprint = fingerprint
    }
}
