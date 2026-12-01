import { useState } from "react"
import { useQuery } from "@tanstack/react-query"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { previewQuery } from "@/services/community-api"
import type { LiveWorkspace } from "@/services/community-api"
import type { WorkspaceDocument, WorkspaceQuery } from "@/shared/workspace-schema"
import {
    WorkspaceComponentTitle,
    WorkspaceDetailValues,
    WorkspaceMetricValue,
    WorkspacePagination,
    WorkspaceQueryContent,
    WorkspaceTable,
} from "./workspace-query-content"

type LegacyDocument = Extract<WorkspaceDocument, { version: 1 }>
type SavedVersion = Pick<LiveWorkspace, "id" | "revision">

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
    const [searchField, setSearchField] = useState(query.fields[0] ?? "")
    const [search, setSearch] = useState("")
    const [applied, setApplied] = useState<{ field: string; value: string }>()
    const [offset, setOffset] = useState(query.offset)
    const [orderBy, setOrderBy] = useState(query.orderBy)
    const activeQuery = {
        ...query,
        offset,
        orderBy,
        filters: [...query.filters, ...(applied ? [{ ...applied, operator: "contains" as const }] : [])],
    }
    const result = useQuery({
        queryKey: ["live-workspace-query", savedVersion ?? null, component.id, activeQuery],
        queryFn: ({ signal }) => previewQuery(activeQuery, signal),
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
                            setOffset(0)
                            setApplied(search ? { field: searchField, value: search } : undefined)
                        }}
                    >
                        <NativeSelect
                            aria-label="搜索字段"
                            className="max-w-36"
                            value={searchField}
                            onChange={(event) => setSearchField(event.target.value)}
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
                            value={search}
                            onChange={(event) => setSearch(event.target.value)}
                        />
                        <Button type="submit" variant="outline">搜索</Button>
                    </form>
                )}
            </div>
            <WorkspaceQueryContent result={result}>
                {(rows) => {
                    if (component.type === "metric") return <WorkspaceMetricValue value={rows[0]?.[component.field]} />
                    if (component.type === "detail") return <WorkspaceDetailValues fields={query.fields} row={rows[0]!} />
                    return (
                        <WorkspaceTable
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
                    pending={result.isPending || result.isFetching}
                    onPage={setOffset}
                />
            )}
        </section>
    )
}
