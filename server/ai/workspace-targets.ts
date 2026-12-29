import type { FieldInspections } from "./field-inspections.js"
import type { TransformPlan } from "./transform-plan.js"
import type { WorkspaceDescription } from "./schemas/workspace-tool-input.js"
import { fitPage, pageLimit, pageStatus } from "./tools/catalog-page.js"
import { bindingIssue } from "./tools/diagnostic.js"

type Inspection = FieldInspections["directory"]
type Transform = TransformPlan["targets"]
type Catalog = NonNullable<WorkspaceDescription["catalog"]>
type Summary = Partial<Record<Catalog, ReturnType<typeof pageStatus> & {
    recent?: { componentId: string; field: string; position: number }
}>>
const pageSize = 40

// Never pass a large partial prefix off as the whole target set. A preview
// either fits in full or supplies the starting cursor for a scoped read.
export class WorkspaceTargets {
    #inspection: Inspection = []
    #transform: Transform = []

    prepare(inspection: Inspection = [], transform: Transform = [], planBytes: number) {
        this.#inspection = inspection
        this.#transform = transform
        const targetCatalog: Summary = {}
        const include = (catalog: Catalog, items: unknown[], total = items.length) => {
            if (!total) return false
            // Share one eighth of the context equally between the two optional previews.
            const fits = total <= pageSize && Buffer.byteLength(JSON.stringify(items)) <= planBytes / 16
            targetCatalog[catalog] = pageStatus(total, fits ? total : 0)
            return fits
        }
        const inspect = include("inspection", inspection)
        const scripts = include("transform", transform, transform.reduce((n, t) => n + t.fields.length, 0))
        return {
            context: {
                ...(inspect && { inspectionTargets: inspection }),
                ...(targetCatalog.inspection && { targetCatalog: { inspection: targetCatalog.inspection } }),
            },
            planning: {
                ...(Object.keys(targetCatalog).length && { targetCatalog }),
                ...(scripts && { transformTargets: transform }),
            },
        }
    }

    page({ catalog, componentId, field, cursor = 0 }: WorkspaceDescription, bytes = Infinity) {
        const match = (id: string, name: string) =>
            (componentId === undefined || componentId === id) && (field === undefined || field === name)
        const read = <T>(items: T[], project: (page: T[]) => object) => {
            const page = items.slice(cursor, cursor + pageSize)
            const data = fitPage(page.length, bytes, n => ({
                catalog, ...pageStatus(items.length, n, cursor), ...project(page.slice(0, n)),
            }))
            return data ? { ok: true as const, data } : pageLimit()
        }
        if (catalog === "inspection") return read(this.#inspection.filter(t => match(t.componentId, t.field)),
            inspectionTargets => ({ inspectionTargets }))
        if (catalog !== "transform") return bindingIssue(["catalog"], "请使用当前目标目录类型。")
        // The cursor counts fields, not components. A wide component can span pages.
        const fields = this.#transform.flatMap(target =>
            target.fields.filter(item => match(target.componentId, item.name)).map(item => ({ target, item })))
        return read(fields, page => {
            const transformTargets: Transform = []
            for (const { target, item } of page) {
                if (transformTargets.at(-1)?.componentId !== target.componentId) transformTargets.push({ ...target, fields: [] })
                transformTargets.at(-1)!.fields.push(item)
            }
            return { transformTargets }
        })
    }
}

// A transport retry may remove previews, never the ability to retrieve them.
export function compactTargets(view: Record<string, unknown>) {
    if (!view.targetCatalog) return
    const summary: Summary = {}
    const source = view.targetCatalog as Summary
    for (const catalog of ["inspection", "transform"] as const) {
        const entry = source[catalog]
        if (entry) summary[catalog] = { ...entry, ...pageStatus(entry.total, 0) }
    }
    view.targetCatalog = summary
    delete view.inspectionTargets
    delete view.transformTargets
}
