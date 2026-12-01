import { useRef, useState } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { Button } from "@/components/ui/button"
import { Sheet, SheetClose, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet"
import { ApiError, previewWorkspaceComponent, queryWorkspaceComponent } from "@/services/community-api"
import type { LiveWorkspace } from "@/services/community-api"
import type { WorkspaceDocument, WorkspaceQuery, WorkspaceRuntimeParams } from "@/shared/workspace-schema"
import { WorkspaceFilterControls } from "./workspace-filter-controls"
import {
    WorkspaceComponentTitle,
    WorkspaceDetailValues,
    WorkspaceMetricValue,
    WorkspacePagination,
    WorkspaceQueryContent,
    WorkspaceRefreshButton,
    WorkspaceTable,
} from "./workspace-query-content"

type InteractiveDocument = Extract<WorkspaceDocument, { version: 2 }>
type DataComponent = Exclude<InteractiveDocument["components"][number], { type: "placeholder" }>
type TableComponent = Extract<DataComponent, { type: "table" }>
type DetailComponent = Extract<DataComponent, { type: "detail" }>
type SavedVersion = Pick<LiveWorkspace, "id" | "revision">
type QueryContext = {
    document: InteractiveDocument
    savedVersion?: SavedVersion
}
type Controls = NonNullable<WorkspaceRuntimeParams["controls"]>

export function InteractiveWorkspaceTable({
    context,
    component,
    query,
    source,
    linkedDetail,
}: {
    context: QueryContext
    component: TableComponent
    query: WorkspaceQuery
    source?: string
    linkedDetail?: { component: DetailComponent; query: WorkspaceQuery }
}) {
    const [controls, setControls] = useState<Controls>({})
    const [offset, setOffset] = useState(query.offset)
    const [orderBy, setOrderBy] = useState<WorkspaceQuery["orderBy"]>()
    const [rowKey, setRowKey] = useState<string | number | null>(null)
    const detailTrigger = useRef<HTMLButtonElement>(null)
    const result = useWorkspaceComponent(context, component.id, { controls, offset, orderBy })
    const keyField = linkedDetail?.component.rowFrom?.keyField

    return (
        <section className="min-w-0 rounded-lg border bg-card">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b p-4">
                <WorkspaceComponentTitle title={component.title} source={source} />
                <WorkspaceRefreshButton result={result} />
            </div>
            {!!component.controls?.length && (
                <WorkspaceFilterControls
                    controls={component.controls}
                    onApply={(values) => {
                        setControls(values)
                        setOffset(0)
                    }}
                />
            )}
            <WorkspaceQueryContent result={result}>
                {(rows) => (
                    <WorkspaceTable
                        fields={query.fields}
                        rows={rows}
                        orderBy={orderBy ?? query.orderBy}
                        onSort={(order) => {
                            setOffset(0)
                            setOrderBy(order)
                        }}
                        rowKeyField={keyField}
                        rowAction={
                            keyField
                                ? (row) => {
                                      const key = row[keyField]
                                      if (typeof key !== "string" && !(typeof key === "number" && Number.isSafeInteger(key))) {
                                          return <span className="text-muted-foreground">记录标识不可用</span>
                                      }
                                      return (
                                          <Button
                                              type="button"
                                              size="sm"
                                              variant="ghost"
                                              aria-haspopup="dialog"
                                              aria-label={`查看详情：${key}`}
                                              onClick={(event) => {
                                                  detailTrigger.current = event.currentTarget
                                                  setRowKey(key)
                                              }}
                                          >
                                              查看详情
                                          </Button>
                                      )
                                  }
                                : undefined
                        }
                    />
                )}
            </WorkspaceQueryContent>
            <WorkspacePagination
                offset={offset}
                limit={query.limit}
                count={result.data?.rows.length ?? 0}
                pending={result.isPending || result.isFetching}
                onPage={setOffset}
            />
            {linkedDetail && (
                <Sheet
                    open={rowKey !== null}
                    onOpenChange={(open) => {
                        if (!open) setRowKey(null)
                    }}
                >
                    <SheetContent showCloseButton={false} finalFocus={detailTrigger} className="w-full gap-0 overflow-y-auto sm:max-w-md">
                        <SheetHeader className="flex-row items-center justify-between gap-2 border-b">
                            <SheetTitle className="min-w-0 wrap-break-word">{linkedDetail.component.title}</SheetTitle>
                            <SheetClose render={<Button type="button" variant="ghost" size="sm" />}>关闭详情</SheetClose>
                        </SheetHeader>
                        {rowKey !== null && (
                            <WorkspaceRowDetail
                                context={context}
                                componentId={linkedDetail.component.id}
                                query={linkedDetail.query}
                                rowKey={rowKey}
                            />
                        )}
                    </SheetContent>
                </Sheet>
            )}
        </section>
    )
}

export function InteractiveSingleValue({
    context,
    component,
    query,
    source,
}: {
    context: QueryContext
    component: Exclude<DataComponent, { type: "table" }>
    query: WorkspaceQuery
    source?: string
}) {
    const result = useWorkspaceComponent(context, component.id, {})
    return (
        <section className="min-w-0 rounded-lg border bg-card">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b p-4">
                <WorkspaceComponentTitle title={component.title} source={source} />
                <WorkspaceRefreshButton result={result} />
            </div>
            <WorkspaceQueryContent result={result}>
                {(rows) =>
                    component.type === "metric" ? (
                        <WorkspaceMetricValue value={rows[0]?.[component.field]} />
                    ) : (
                        <WorkspaceDetailValues fields={query.fields} row={rows[0]!} />
                    )
                }
            </WorkspaceQueryContent>
        </section>
    )
}

function WorkspaceRowDetail({
    context,
    componentId,
    query,
    rowKey,
}: {
    context: QueryContext
    componentId: string
    query: WorkspaceQuery
    rowKey: string | number
}) {
    const result = useWorkspaceComponent(context, componentId, { rowKey })
    return (
        <WorkspaceQueryContent result={result} emptyMessage="这条记录已不存在或不在当前范围内。">
            {(rows) => <WorkspaceDetailValues fields={query.fields} row={rows[0]!} />}
        </WorkspaceQueryContent>
    )
}

function useWorkspaceComponent({ document, savedVersion }: QueryContext, componentId: string, params: WorkspaceRuntimeParams) {
    const client = useQueryClient()
    const scope = savedVersion ? ["saved", savedVersion.id, savedVersion.revision] : ["draft", document]
    return useQuery({
        queryKey: ["live-workspace-query", scope, componentId, params],
        queryFn: async ({ signal }) => {
            if (!savedVersion) return previewWorkspaceComponent(document, componentId, params, signal)
            try {
                return await queryWorkspaceComponent(savedVersion, componentId, params, signal)
            } catch (error) {
                if (error instanceof ApiError && error.status === 409) {
                    void client.invalidateQueries({ queryKey: ["live-workspaces"] })
                }
                throw error
            }
        },
        retry: false,
        staleTime: 0,
    })
}
