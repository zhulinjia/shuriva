import type { WorkspaceDocument } from "../../shared/schemas/workspace.js"
import type { EditPlan } from "../workspaces/editing/schemas/edit-plan.js"
import type { GenerationScope } from "./generation-sources.js"
import { rootBindings } from "./binding-evidence.js"
import type { BindingEvidence } from "./binding-evidence.js"
import { describeDataset } from "./tools/describe-dataset.js"

// A turn owns only execution context. Business choices live in the submitted
// operation. An earlier suggestion never becomes an acceptance condition.
export class WorkspaceTask {
    readonly #current?: WorkspaceDocument
    readonly #scope: GenerationScope
    #target?: { sourceId: string; tableName: string }
    #page?: object

    constructor(scope: GenerationScope, private readonly evidence: BindingEvidence, current?: WorkspaceDocument, private readonly onDescribe?: (ok: boolean) => void) {
        this.#current = current
        this.#scope = scope
    }

    appendTarget(plan?: EditPlan) {
        return plan?.actions.some(action => action.kind === "add") ? this.#current : undefined
    }

    private boundTable(plan?: EditPlan) {
        const current = this.appendTarget(plan)
        if (!current) return
        if (this.#scope.target) return
        const { queries } = rootBindings(current)
        const first = queries[0]
        if (!first || queries.some(q => q.api || q.datasourceId !== first.datasourceId || q.table !== first.table)) return
        return { sourceId: first.datasourceId, tableName: first.table }
    }

    // Reuse the model-facing projection, including field limits and
    // descriptions. Register exactly the projected fields, never other pages,
    // relation mappings, or capabilities not supplied to the model.
    guide(plan: EditPlan | undefined, observed: (source: string, table: string) => boolean, bytes: number) {
        const target = this.#target ??= this.boundTable(plan)
        const append = !!this.appendTarget(plan)
        if (!append) return
        if (target && !observed(target.sourceId, target.tableName) && !this.#page) {
            const page = describeDataset.execute(target, { getDataset: (id, name) => this.#scope.getDataset(id, name) })
            this.onDescribe?.(page.ok)
            if (page.ok && !page.data.api) {
                const { columns, description, nextCursor } = page.data
                const summary = { description, nextCursor,
                    columns: columns.map(({ name, type, description, nullable }) =>
                        ({ name, type, description, nullable })) }
                if (Buffer.byteLength(JSON.stringify(summary)) <= bytes) {
                    this.#page = summary
                    this.evidence.recordPage(target.sourceId, target.tableName, columns.map(c => c.name), [])
                }
            }
        }
        const metadata = target && !observed(target.sourceId, target.tableName) ? this.#page : undefined
        return { append, ...(metadata && { binding: target, metadata }) }
    }

}
