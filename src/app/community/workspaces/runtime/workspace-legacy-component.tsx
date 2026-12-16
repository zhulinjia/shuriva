import { useTablePage } from "./use-table-page"
import { useWorkspaceComponent, type QueryContext } from "./use-workspace-component"
import { WorkspaceMetricValue } from "@/components/workspace-blocks/shared/metric-value"
import { useState } from "react"
import { Button } from "@/components/ui/button"
import { LegacySearch } from "@/components/workspace-blocks/table/legacy-search"
import type { WorkspaceDocument, WorkspaceQuery } from "@shared/schemas/workspace"
import { WorkspaceComponentTitle, WorkspaceQueryActions, WorkspaceQueryContent, WorkspaceReadError } from "@/components/workspace-blocks/shared/query-content"
import { WorkspaceDetailValues } from "@/components/workspace-blocks/detail/detail-block"
import { TableQueryContent, WorkspacePagination, WorkspaceTable } from "@/components/workspace-blocks/table"

type LegacyDocument = Extract<WorkspaceDocument, { version: 1 }>

type LegacyProps = {
    context: QueryContext
    component: Exclude<LegacyDocument["components"][number], { type: "placeholder" }>
    query: WorkspaceQuery
    source?: string
}

export function LegacyWorkspaceComponent(props: LegacyProps) {
    if (props.component.type === "table") return <LegacyTable {...props} />
    return <LegacyValue {...props} component={props.component} />
}

function LegacyValue({ context, component, query, source }: LegacyProps & {
    component: Exclude<LegacyProps["component"], { type: "table" }>
}) {
    const result = useWorkspaceComponent(context, component.id, {})
    return (
        <section aria-label={component.title} className="min-w-0 rounded-lg border bg-card">
            <div className="flex items-center gap-2 border-b p-4">
                <WorkspaceComponentTitle title={component.title} source={source} />
                <WorkspaceQueryActions title={component.title} result={result} />
            </div>
            <WorkspaceQueryContent result={result}>
                {(rows) => component.type === "metric" ? <WorkspaceMetricValue value={rows[0]?.[component.field]} />
                    : <WorkspaceDetailValues lookup={query.lookup} fields={query.fields} row={rows[0]!} />}
            </WorkspaceQueryContent>
        </section>
    )
}

function LegacyTable({ context, component, query, source }: LegacyProps) {
    const [applied, setApplied] = useState<{ field: string; value: string }>()
    const [offset, setOffset] = useState(query.offset)
    // The stored sort may use a non-displayed field. Only user overrides are runtime parameters.
    const [orderBy, setOrderBy] = useState<WorkspaceQuery["orderBy"]>()
    const { result, pagination, displayed } = useTablePage(context, component.id, { offset, orderBy, search: applied }, setOffset)
    const [showAll, setShowAll] = useState(false)
    const visible = showAll ? query.fields : query.fields.filter(field => !result.defaultHidden?.includes(field))
    const searchable = visible.filter(field => !result.disabledFields?.filter.includes(field))

    return (
        <section aria-label={component.title} className="min-w-0 rounded-lg border bg-card">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b p-4">
                <WorkspaceComponentTitle title={component.title} source={source} />
                {!!result.defaultHidden?.length && <Button variant="outline" size="sm" onClick={() => setShowAll(!showAll)}>
                    {showAll ? "恢复默认列" : "显示全部列"}
                </Button>}
                {!!searchable.length && <LegacySearch
                    fields={searchable}
                    onSearch={(filter) => {
                        setOffset(0)
                        setApplied((current) => current?.field === filter?.field && current?.value === filter?.value ? current : filter)
                    }}
                />}
                <WorkspaceQueryActions title={component.title} result={result} />
            </div>
            <TableQueryContent result={result} offset={offset} limit={query.limit}>
                {(rows) => !visible.length ? <p className="p-4 text-sm">暂无显示列，可选择显示全部列。</p> : (
                    <WorkspaceTable
                        lookup={query.lookup}
                        fields={visible}
                        disabledSorts={result.disabledFields?.sort}
                        rows={rows}
                        orderBy={displayed.orderBy ?? query.orderBy}
                        busy={result.pending}
                        pageKey={JSON.stringify(displayed)}
                        retained={result.retained}
                        onSort={(order) => {
                            setOffset(0)
                            setOrderBy(order)
                        }}
                    />
                )}
            </TableQueryContent>
            <WorkspacePagination
                {...pagination}
                offset={displayed.offset ?? 0}
                limit={query.limit}
                count={result.rows.length}
                hasMore={result.hasMore}
                pending={result.pending || result.retained}
                onPage={setOffset}
            />
            {result.retained && <WorkspaceReadError result={result} retained />}
        </section>
    )
}
