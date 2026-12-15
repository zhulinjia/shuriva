import { useWorkspaceComponent, type QueryContext } from "./use-workspace-component"
import { WorkspaceMetricValue } from "@/components/workspace-blocks/shared/metric-value"
import { useState } from "react"
import { LegacySearch } from "@/components/workspace-blocks/table/legacy-search"
import type { WorkspaceDocument, WorkspaceQuery } from "@shared/schemas/workspace"
import { WorkspaceComponentTitle, WorkspaceQueryContent } from "@/components/workspace-blocks/shared/query-content"
import { WorkspaceDetailValues } from "@/components/workspace-blocks/detail/detail-block"
import { WorkspacePagination, WorkspaceTable } from "@/components/workspace-blocks/table"

type LegacyDocument = Extract<WorkspaceDocument, { version: 1 }>

export function LegacyWorkspaceComponent({
    context,
    component,
    query,
    source,
}: {
    context: QueryContext
    component: Exclude<LegacyDocument["components"][number], { type: "placeholder" }>
    query: WorkspaceQuery
    source?: string
}) {
    const [applied, setApplied] = useState<{ field: string; value: string }>()
    const [offset, setOffset] = useState(query.offset)
    // The stored sort may use a non-displayed field. Only user overrides are runtime parameters.
    const [orderBy, setOrderBy] = useState<WorkspaceQuery["orderBy"]>()
    const params = component.type === "table" ? { offset, orderBy, search: applied } : {}
    const result = useWorkspaceComponent(context, component.id, params, { pageInfo: component.type === "table" })

    return (
        <section aria-label={component.title} className="min-w-0 rounded-lg border bg-card">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b p-4">
                <WorkspaceComponentTitle title={component.title} source={source} />
                {component.type === "table" && (
                    <LegacySearch
                        fields={query.fields}
                        onSearch={(filter) => {
                            setOffset(0)
                            setApplied((current) => current?.field === filter?.field && current?.value === filter?.value ? current : filter)
                        }}
                    />
                )}
            </div>
            <WorkspaceQueryContent result={result}>
                {(rows) => {
                    if (component.type === "metric") return <WorkspaceMetricValue value={rows[0]?.[component.field]} />
                    if (component.type === "detail") return <WorkspaceDetailValues lookup={query.lookup} fields={query.fields} row={rows[0]!} />
                    return (
                        <WorkspaceTable
                            lookup={query.lookup}
                            fields={query.fields}
                            rows={rows}
                            orderBy={orderBy ?? query.orderBy}
                            onSort={(order) => {
                                setOffset(0)
                                setOrderBy(order)
                            }}
                        />
                    )
                }}
            </WorkspaceQueryContent>
            {component.type === "table" && (
                <WorkspacePagination
                    offset={offset}
                    limit={query.limit}
                    count={result.rows.length}
                    hasMore={result.hasMore}
                    pending={result.pending}
                    onPage={setOffset}
                />
            )}
        </section>
    )
}
