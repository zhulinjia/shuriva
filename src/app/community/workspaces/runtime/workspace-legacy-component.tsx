import { WorkspaceMetricValue } from "../displays/workspace-metric-value"
import { workspaceResultsKey } from "../../queries"
import { useState } from "react"
import { useQuery } from "@tanstack/react-query"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { previewQuery, queryWorkspaceComponent } from "@/services/api/workspaces"
import type { StoredWorkspace } from "@shared/schemas/workspace-response"
import type { WorkspaceDocument, WorkspaceQuery } from "@shared/schemas/workspace"
import {
    WorkspaceComponentTitle,
    WorkspaceDetailValues,
    WorkspacePagination,
    WorkspaceQueryContent,
    WorkspaceTable,
} from "./workspace-query-content"

type LegacyDocument = Extract<WorkspaceDocument, { version: 1 }>
type SavedVersion = Pick<StoredWorkspace, "id" | "revision">

export function LegacyWorkspaceComponent({
    component,
    query,
    source,
    savedVersion,
}: {
    component: Exclude<LegacyDocument["components"][number], { type: "placeholder" }>
    query: WorkspaceQuery
    source?: string
    savedVersion?: SavedVersion
}) {
    const [applied, setApplied] = useState<{ field: string; value: string }>()
    const [offset, setOffset] = useState(query.offset)
    const [orderBy, setOrderBy] = useState(query.orderBy)
    const params = component.type === "table" ? { offset, orderBy, search: applied } : {}
    const result = useQuery({
        queryKey: [...workspaceResultsKey(query.datasourceId), savedVersion ?? query, component.id, params],
        queryFn: ({ signal }) => {
            if (savedVersion) return queryWorkspaceComponent(savedVersion, component.id, params, signal, component.type === "table")
            return previewQuery({
                ...query, offset, orderBy,
                filters: applied ? [...query.filters, { ...applied, operator: "contains" }] : query.filters,
            }, signal, component.type === "table")
        },
        retry: false,
    })

    return (
        <section className="min-w-0 rounded-lg border bg-card">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b p-4">
                <WorkspaceComponentTitle title={component.title} source={source} />
                {component.type === "table" && (
                    <form
                        className="flex max-w-full flex-wrap gap-2"
                        onSubmit={(event) => {
                            event.preventDefault()
                            const form = new FormData(event.currentTarget)
                            const field = form.get("field")
                            const value = form.get("search")
                            setOffset(0)
                            const filter = typeof field === "string" && typeof value === "string" && value ? { field, value } : undefined
                            setApplied((current) => current?.field === filter?.field && current?.value === filter?.value ? current : filter)
                        }}
                    >
                        <NativeSelect
                            aria-label="搜索字段"
                            className="max-w-36"
                            name="field"
                            defaultValue={query.fields[0]}
                        >
                            {query.fields.map((field) => (
                                <NativeSelectOption key={field} value={field}>
                                    {field}
                                </NativeSelectOption>
                            ))}
                        </NativeSelect>
                        <Input
                            className="h-8 w-36"
                            aria-label="搜索内容"
                            placeholder="输入搜索关键词"
                            name="search"
                        />
                        <Button type="submit" variant="outline">搜索</Button>
                    </form>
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
                            orderBy={orderBy}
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
                    count={result.data?.rows.length ?? 0}
                    hasMore={result.data?.hasMore === true}
                    pending={result.isPending || result.isFetching}
                    onPage={setOffset}
                />
            )}
        </section>
    )
}
