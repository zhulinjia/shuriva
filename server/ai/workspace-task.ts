import type { WorkspaceDocument } from "../../shared/schemas/workspace.js"
import type { DraftRequest } from "./draft-validation.js"
import type { EditPlan } from "./schemas/edit-plan.js"
import type { GenerationScope } from "./generation-sources.js"
import { rootBindings } from "./binding-evidence.js"
import type { BindingEvidence } from "./binding-evidence.js"
import { describeDataset } from "./tools/describe-dataset.js"

export function dataAddition(plan?: EditPlan) {
    if (plan?.actions.length !== 1) return
    const action = plan.actions[0]
    if (action?.kind !== "add") return
    const types = new Set(action.outputs)
    if (types.size === 1 && !types.has("detail") ||
        action.outputs.length === 2 && types.has("count") && types.has("table")) return action
}

// A turn owns only execution context. Business choices live in the submitted
// operation. An earlier suggestion never becomes an acceptance condition.
export class WorkspaceTask {
    continuation?: EditPlan["continuation"]

    continueAs(choice: EditPlan["continuation"]) {
        if (!choice) return
        this.continuation = choice
        if (choice === "new") this.#request.filterApproval = undefined
    }

    readonly #approval: DraftRequest["filterApproval"]

    restart() {
        this.continuation = undefined
        this.#request.filterApproval = this.#approval
        this.bindingFailure = undefined
    }

    readonly #current?: WorkspaceDocument
    readonly #scope: GenerationScope
    readonly #request: DraftRequest
    #target?: { sourceId: string; tableName: string }
    #page?: object
    bindingFailure?: string

    visibleComponent(id: unknown) {
        return this.#current && rootBindings(this.#current).components.find(c => c.id === id)
    }

    visibleQuery(id: unknown) {
        return this.#current && rootBindings(this.#current).queries.find(q => q.id === id)
    }

    visibleComponentQuery(id: unknown) {
        const component = this.visibleComponent(id)
        return component && component.type !== "placeholder" ? this.visibleQuery(component.queryId) : undefined
    }

    constructor(request: DraftRequest, scope: GenerationScope, private readonly evidence: BindingEvidence, current?: WorkspaceDocument) {
        this.#current = current
        this.#scope = scope
        this.#request = request
        this.#approval = request.filterApproval
    }

    appendTarget(plan?: EditPlan) {
        return dataAddition(plan) ? this.#current : undefined
    }

    knowsEmptyRules(args: Record<string, unknown>) {
        const target = this.#target
        if (!target || !this.#page || !("businessRuleCount" in this.#page) || this.#page.businessRuleCount !== 0) return false
        return target.sourceId === args.sourceId && target.tableName === args.tableName && !args.cursor &&
            (args.field === undefined || typeof args.field === "string" &&
                this.evidence.observedColumns(target.sourceId, target.tableName)?.has(args.field))
    }

    private preferred(plan?: EditPlan) {
        const current = this.appendTarget(plan)
        if (!current) return
        if (this.#scope.target) return
        const { queries } = rootBindings(current)
        const first = queries[0]
        if (!first || queries.some(q => q.sql || q.lookup || q.datasourceId !== first.datasourceId || q.table !== first.table)) return
        return { sourceId: first.datasourceId, tableName: first.table }
    }

    // Reuse the model-facing projection, including masking, field limits and
    // descriptions. Register exactly the projected fields, never other pages,
    // relation mappings, or capabilities not supplied to the model.
    guide(plan: EditPlan | undefined, observed: (source: string, table: string) => boolean, bytes: number) {
        const target = this.#target ??= this.preferred(plan)
        const append = !!this.appendTarget(plan)
        if (!append) return
        if (target && !observed(target.sourceId, target.tableName) && !this.#page) {
            const page = describeDataset.execute(target, { getDataset: (id, name) => this.#scope.getDataset(id, name) })
            if (page.ok && !page.data.api) {
                const { columns, description, businessRuleCount, nextCursor } = page.data
                const summary = { description, businessRuleCount, nextCursor,
                    columns: columns.map(({ name, type, description, nullable, capabilities }) =>
                        ({ name, type, description, nullable, capabilities })) }
                if (Buffer.byteLength(JSON.stringify(summary)) <= bytes) {
                    this.#page = summary
                    this.evidence.recordPage(target.sourceId, target.tableName, columns.map(c => c.name), [])
                }
            }
        }
        const metadata = target && !observed(target.sourceId, target.tableName) ? this.#page : undefined
        const output = dataAddition(plan)?.outputs
        const mode = output?.every(type => type === "count") ? "count"
            : output?.every(type => type === "metric") ? "aggregate" : undefined
        return { append, preferred: target, metadata,
            ...(mode && { readContract: { mode, measureRequired: mode === "aggregate" } }) }
    }

}
