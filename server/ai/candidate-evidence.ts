import { containingSubview } from "../../shared/workspace-subviews.js"
import { changedActionBindings } from "../actions/bindings.js"
import type { WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { getWorkspaceComponentBinding, validateWorkspaceBindings, validateWorkspaceComponentBinding } from "../workspaces/runtime-validation.js"
import type { BindingEvidence } from "./binding-evidence.js"
import type { GenerationScope } from "./generation-sources.js"
import type { Proposal } from "./schemas/workspace-tool-input.js"
import type { WorkspaceDraftIssue } from "./tools/types.js"
import { datasetPageSize } from "./tools/describe-dataset.js"
import { isDeepStrictEqual } from "node:util"
import { additionScope } from "./workspace-edit.js"
import { invalidTarget } from "./candidate-bindings.js"
import { resolveAction, type Editor } from "./candidate-editor.js"

type Proof = { editor: Editor; scope: GenerationScope; evidence: BindingEvidence }

function verifyMappings({ editor, evidence }: Proof, document: WorkspaceDocument, current: WorkspaceDocument | null): WorkspaceDraftIssue[] | undefined {
    // Check from the candidate side too. Replacing both IDs must not let a new mapping
    // inherit evidence from the previously saved relation.
    if (!editor.count) {
        for (const item of document.components) {
            if (item.type !== "table" || !item.rowsFrom) continue
            const old = current?.components.find((prior) => prior.id === item.id)
            if (old?.type === "table" && old.queryId === item.queryId &&
                old.rowsFrom?.mappingFingerprint === item.rowsFrom.mappingFingerprint &&
                old.rowsFrom.componentId === item.rowsFrom.componentId) continue
            const binding = getWorkspaceComponentBinding(document, item.id)
            const { datasourceId, table } = binding.query
            if (!binding.parent || !evidence.observedMapping(datasourceId, binding.parent.query.table, table, item.rowsFrom)) {
                return [{ code: "invalid_binding", path: ["components", "rowsFrom"], message: "绑定前请核实两表的关联字段。" }]
            }
        }
    }
}

function verifyActions({ editor, evidence, scope }: Proof, document: WorkspaceDocument, create: boolean): WorkspaceDraftIssue[] | undefined {
    if (!editor.count) {
        for (const { action, query } of changedActionBindings(document, create ? undefined : editor.original)) {
            if (!evidence.observedAction(action, query)) {
                return [{ code: "invalid_binding", path: ["actions"], message: "请先查询该来源的操作目录并核实所需字段。" }]
            }
        }
        for (const action of document.actions ?? []) {
            const binding = resolveAction(scope, document, action)
            if (binding?.bindingFingerprint !== action.bindingFingerprint) return invalidTarget()
        }
    }
}

export function verifyEvidence(
    proof: Proof,
    document: WorkspaceDocument,
    current: WorkspaceDocument | null,
    { mode, candidate }: Proposal,
    previous: Editor["previous"] | undefined,
    retained: Editor["original"],
): WorkspaceDraftIssue[] | undefined {
    const { editor, evidence, scope } = proof
    const { count } = editor
    const create = mode === "create"
    const known = evidence.project(scope.bindings, retained, count?.component.id)
    const issues = verifyMappings(proof, document, current) ?? verifyActions(proof, document, create)
    if (issues) return issues
    try {
        // checkDraft already validated the restored bindings against the authorized schema.
        // Private children are immutable here (respectsOwnership). Their dependencies must
        // never justify another query, even in a mixed batch.
        const privateIds = new Set(retained?.components.flatMap(item =>
            item.type !== "placeholder" && containingSubview(retained, item) ? [item.queryId] : []))
        const observed = new Set(document.queries.filter(q => {
            const prior = previous?.get(q.id)
            if (privateIds.has(q.id) && isDeepStrictEqual(q, prior)) return false
            return !q.sql || !retained || prior?.sql !== q.sql
        }).map(q => q.id))
        if (count) {
            const binding = getWorkspaceComponentBinding(document, count.component.id)
            if (observed.has(binding.query.id)) validateWorkspaceComponentBinding(binding, known)
        } else validateWorkspaceBindings(document, known, observed)
    } catch {
        // Only after the complete plan has passed the authorized schema.
        // Never infer a source, choose another field or expand a hidden binding.
        const addition = mode === "operations" && additionScope(candidate)
        const missingPages = addition ? findMissingPages(proof, addition) : undefined
        return [{ code: "invalid_binding", path: ["queries", "fields"], message: "新增绑定需要已核实的字段和关系。", missingPages }]
    }
}

function findMissingPages({ scope, evidence }: Proof, { queries, displays }: NonNullable<ReturnType<typeof additionScope>>) {
    const pages = new Map<string, { sourceId: string; tableName: string; cursor: number }>()
    for (const [i, { datasourceId: sourceId, table: tableName, metrics, dimensions, timeField, filters }] of queries.entries()) {
        const dataset = scope.getDataset(sourceId, tableName)
        if (!dataset) return
        const known = evidence.observedColumns(sourceId, tableName)
        const periods = displays.flatMap(item => item.index === i && item.period ? [item.period.field] : [])
        for (const field of [...metrics.map((m) => m.field), ...dimensions, timeField, ...periods, ...filters.map((f) => f.field)]) {
            if (!field || known?.has(field)) continue
            const index = dataset.columns.findIndex((column) => column.name === field)
            if (index < 0) return
            const cursor = index - index % datasetPageSize
            pages.set(JSON.stringify([sourceId, tableName, cursor]), { sourceId, tableName, cursor })
        }
    }
    return pages.size ? [...pages.values()] : undefined
}
