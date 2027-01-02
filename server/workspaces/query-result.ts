import type { WorkspaceDocument, WorkspaceRuntimeParams } from "../../shared/schemas/workspace.js"
import type { QueryRow } from "../datasources/contracts.js"
import type { CalendarBounds } from "../../shared/schemas/time-range.js"
import { executeWorkspaceComponent, type ComponentOrigin, type ComponentReadOptions, type WorkspaceSources } from "./runtime.js"

function pageResult(rows: QueryRow[], limit?: number) {
    if (limit === undefined) return { rows }
    return { rows: rows.slice(0, limit), hasMore: rows.length > limit }
}

export function componentPageLimit(document: WorkspaceDocument, componentId: string, params?: WorkspaceRuntimeParams, pageInfo = false) {
    const component = document.components.find((item) => item.id === componentId)
    let limit: number | undefined
    if (pageInfo && component?.type === "table") {
        limit = params?.table?.pageSize ?? document.queries.find((query) => query.id === component.queryId)?.limit
    } else if (pageInfo && component?.type === "chart") {
        limit = document.queries.find((query) => query.id === component.queryId)?.limit
    }
    return limit
}

// Historical filters and boundary labels are private. Release only the resolved grain.
export function chartResult(calendar: CalendarBounds | undefined, history: boolean) {
    return calendar && (history ? { grain: calendar.unit } : { calendar })
}

export async function readComponentResult(
    sources: WorkspaceSources, document: WorkspaceDocument, componentId: string,
    params: WorkspaceRuntimeParams | undefined, options: ComponentReadOptions,
    origin: ComponentOrigin,
) {
    const limit = componentPageLimit(document, componentId, params, options.pageInfo)
    let defaults: Parameters<NonNullable<ComponentReadOptions["defaults"]>>[0] = {}
    let calendar: Parameters<NonNullable<ComponentReadOptions["calendar"]>>[0] | undefined
    const execution: ComponentReadOptions = {
        ...options, pageInfo: limit !== undefined, defaults: fields => { defaults = fields }, calendar: value => { calendar = value },
    }
    const rows = await executeWorkspaceComponent(sources, document, componentId, params, execution, origin)
    return { ...pageResult(rows, limit), ...defaults, ...chartResult(calendar, origin.kind === "preview" && !!origin.snapshot) }
}
