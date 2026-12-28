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
export function columnOrigin(query: WorkspaceQuery, field: string, projection: Projection) {
    const origin = projection.dataset?.origins.get(field)
    // Keep the reserved slot stable for saved display and script binding fingerprints.
    return [field, origin?.table, origin?.field, createHash("sha256")
        .update(JSON.stringify([query.sql, query.api, query.timeAxis, null])).digest("hex")]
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
        const dimensions = query.annotations?.measures?.some((item) => item.as === field)
            ? query.annotations?.dimensions?.map((key) => columnOrigin(query, key, projection)) : undefined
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
