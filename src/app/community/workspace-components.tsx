import { useState } from "react"
import type { LiveWorkspace } from "@/services/community-api"
import type { WorkspaceDocument, WorkspaceRuntimeParams } from "@/shared/workspace-schema"
import { WorkspaceFilterControls } from "./workspace-filter-controls"
import { defaultControlValues, sharedFilterGroups } from "./workspace-filter-state"
import { LegacyWorkspaceComponent } from "./workspace-legacy-component"
import { InteractiveCount, InteractiveSingleValue, InteractiveWorkspaceTable } from "./workspace-runtime-components"

type InteractiveDocument = Extract<WorkspaceDocument, { version: 2 }>
type DetailComponent = Extract<InteractiveDocument["components"][number], { type: "detail" }>
type SavedVersion = Pick<LiveWorkspace, "id" | "revision">
type Controls = NonNullable<WorkspaceRuntimeParams["controls"]>
type TableState = { shared?: Controls; offset?: number }

export function LiveWorkspaceComponents({
    document,
    savedVersion,
    sourceNames,
    editCount,
}: {
    document: WorkspaceDocument
    savedVersion?: SavedVersion
    sourceNames: ReadonlyMap<string, string>
    editCount: { targetId: string | null; disabled: boolean; select: (id: string) => void }
}) {
    const [tableStates, setTableStates] = useState(new Map<string, TableState>())
    const queries = new Map(document.queries.map((query) => [query.id, query]))
    const showSource = new Set(document.queries.map((query) => query.datasourceId)).size > 1
    const linkedDetails = new Map<string, DetailComponent>()
    const groups = sharedFilterGroups(document)
    if (document.version === 2) {
        for (const component of document.components) {
            if (component.type === "detail" && component.rowFrom) linkedDetails.set(component.rowFrom.componentId, component)
        }
    }

    function sharedValues(tableId: string) {
        return tableStates.get(tableId)?.shared ?? defaultControlValues(groups.get(tableId)?.controls ?? [])
    }

    function updateTableState(tableId: string, update: TableState) {
        setTableStates((states) => new Map(states).set(tableId, { ...states.get(tableId), ...update }))
    }

    return (
        <div className="grid gap-4 p-5 md:p-7">
            {Array.from(groups, ([tableId, group]) => (
                <section key={tableId} aria-label={`${group.title}共享筛选`} className="min-w-0 rounded-lg border bg-card">
                    <h2 className="px-4 pt-3 text-label font-medium">{group.title} · 共享筛选</h2>
                    <WorkspaceFilterControls
                        controls={group.controls}
                        shared
                        onApply={(shared) => updateTableState(tableId, { shared, offset: 0 })}
                    />
                </section>
            ))}
            {document.components.map((component) => {
                if (component.type === "placeholder") {
                    return (
                        <section key={component.id} className="min-w-0 rounded-lg border border-dashed border-border bg-muted/20 p-4">
                            <div className="flex flex-wrap items-center gap-2">
                                <h2 className="text-label font-medium">{component.title}</h2>
                                <span className="rounded-md border border-border px-1.5 py-0.5 text-caption text-muted-foreground">待接入</span>
                            </div>
                            <p className="mt-2 text-label leading-relaxed text-muted-foreground">{component.description}</p>
                        </section>
                    )
                }

                const query = queries.get(component.queryId)
                if (!query) return null

                const source = showSource ? sourceNames.get(query.datasourceId) : undefined
                if (component.type === "count") {
                    if (document.version !== 2) return null
                    const binding = component.filtersFrom
                    const controls = binding
                        ? Object.fromEntries(Object.entries(sharedValues(binding.tableId)).filter(([id]) => binding.controlIds.includes(id)))
                        : {}
                    return (
                        <InteractiveCount
                            key={component.id}
                            context={{ document, savedVersion }}
                            component={component}
                            controls={controls}
                            source={source}
                            selected={editCount.targetId === component.id}
                            editDisabled={editCount.disabled}
                            onEdit={() => editCount.select(component.id)}
                        />
                    )
                }
                if (document.version === 1) {
                    return (
                        <LegacyWorkspaceComponent
                            key={component.id}
                            component={component}
                            query={query}
                            source={source}
                            savedVersion={savedVersion}
                        />
                    )
                }
                if (component.type === "table") {
                    const detail = linkedDetails.get(component.id)
                    const detailQuery = detail ? queries.get(detail.queryId) : undefined
                    const shared = groups.get(component.id)?.controls
                    const local = "controls" in component
                        ? component.controls?.filter((control) => !shared?.some((item) => item.id === control.id))
                        : undefined
                    return (
                        <InteractiveWorkspaceTable
                            key={component.id}
                            context={{ document, savedVersion }}
                            component={component}
                            query={query}
                            source={source}
                            sharedValues={sharedValues(component.id)}
                            localControls={local ?? []}
                            offset={tableStates.get(component.id)?.offset ?? query.offset}
                            onPage={(offset) => updateTableState(component.id, { offset })}
                            linkedDetail={detail && detailQuery ? { component: detail, query: detailQuery } : undefined}
                        />
                    )
                }
                if (component.type === "detail" && "rowFrom" in component && component.rowFrom) return null
                return (
                    <InteractiveSingleValue
                        key={component.id}
                        context={{ document, savedVersion }}
                        component={component}
                        query={query}
                        source={source}
                    />
                )
            })}
        </div>
    )
}
