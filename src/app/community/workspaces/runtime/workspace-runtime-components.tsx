import { WorkspaceMetricValue } from "../displays/workspace-metric-value"
import { workspaceListQuery, workspaceResultsKey } from "../../queries"
import { useRef, useState } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { Pencil } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Sheet, SheetClose, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet"
import { ApiError } from "@/services/api/http"
import { previewWorkspaceComponent, queryWorkspaceComponent } from "@/services/api/workspaces"
import { WORKSPACE_ROW_KEY_MAX_LENGTH } from "@shared/schemas/workspace"
import type { StoredWorkspace } from "@shared/schemas/workspace-response"
import type { WorkspaceControl, WorkspaceDocument, WorkspaceQuery, WorkspaceRuntimeParams } from "@shared/schemas/workspace"
import { getCountDisplayView } from "../displays/count-display-registry"
import { WorkspaceFilterControls } from "./workspace-filter-controls"
import { defaultControlValues, retainControlValues } from "./workspace-filter-state"
import {
    WorkspaceComponentTitle,
    WorkspaceDetailValues,
    WorkspacePagination,
    WorkspaceQueryContent,
    WorkspaceRefreshButton,
    WorkspaceTable,
} from "./workspace-query-content"

type InteractiveDocument = Extract<WorkspaceDocument, { version: 2 }>
type DataComponent = Exclude<InteractiveDocument["components"][number], { type: "placeholder" }>
type TableComponent = Extract<DataComponent, { type: "table" }>
type DetailComponent = Extract<DataComponent, { type: "detail" }>
type SavedVersion = Pick<StoredWorkspace, "id" | "revision">
export type WorkspaceQueryScope = readonly [kind: "draft" | "saved", id: string, binding: string | number]
type QueryContext = {
    datasourceId: string
    scope: WorkspaceQueryScope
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
    sharedValues,
    localControls,
    offset,
    onPage,
}: {
    context: QueryContext
    component: TableComponent
    query: WorkspaceQuery
    source?: string
    sharedValues: Controls
    localControls: WorkspaceControl[]
    offset: number
    onPage: (offset: number) => void
    linkedDetail?: { component: DetailComponent; query: WorkspaceQuery; context: QueryContext }
}) {
    const [controls, setControls] = useState<Controls>(() => defaultControlValues(localControls))
    const [orderBy, setOrderBy] = useState<WorkspaceQuery["orderBy"]>()
    const [rowKey, setRowKey] = useState<string | number | null>(null)
    const detailTrigger = useRef<HTMLButtonElement>(null)
    const result = useWorkspaceComponent(context, component.id, { controls: { ...sharedValues, ...controls }, offset, orderBy }, true, true)
    const keyField = linkedDetail?.component.rowFrom?.keyField

    return (
        <section className="min-w-0 rounded-lg border bg-card">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b p-4">
                <WorkspaceComponentTitle title={component.title} source={source} />
                <WorkspaceRefreshButton result={result} />
            </div>
            {localControls.length > 0 && (
                <WorkspaceFilterControls
                    controls={localControls}
                    onApply={(values) => {
                        setControls((current) => retainControlValues(current, values))
                        onPage(0)
                    }}
                />
            )}
            <WorkspaceQueryContent result={result}>
                {(rows) => (
                    <WorkspaceTable
                        lookup={query.lookup}
                        fields={query.fields}
                        rows={rows}
                        orderBy={orderBy ?? query.orderBy}
                        onSort={(order) => {
                            onPage(0)
                            setOrderBy(order)
                        }}
                        rowKeyField={keyField}
                        rowAction={
                            keyField
                                ? (row) => {
                                      const key = row[keyField]
                                      if (!(typeof key === "string" && key.length <= WORKSPACE_ROW_KEY_MAX_LENGTH) && !(typeof key === "number" && Number.isSafeInteger(key))) {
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
                hasMore={result.data?.hasMore === true}
                pending={result.isPending || result.isFetching}
                onPage={onPage}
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
                                context={linkedDetail.context}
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

export function InteractiveCount({
    context,
    component,
    controls,
    source,
    selected,
    editDisabled,
    onEdit,
}: {
    context: QueryContext
    component: Extract<DataComponent, { type: "count" }>
    controls: Controls
    source?: string
    selected: boolean
    editDisabled: boolean
    onEdit: () => void
}) {
    const display = component.display && getCountDisplayView(component.display.type)
    const missingDisplay = Boolean(component.display && !display)
    const result = useWorkspaceComponent(context, component.id, { controls }, !missingDisplay)
    return (
        <section aria-label={component.title} data-selected={selected} className="min-w-0 rounded-lg border bg-card data-[selected=true]:border-primary">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b p-4">
                <WorkspaceComponentTitle title={component.title} source={source} />
                {!missingDisplay && (
                    <div className="flex items-center gap-1">
                        <Button
                            type="button"
                            size="sm"
                            variant={selected ? "secondary" : "ghost"}
                            aria-label={`修改指标卡：${component.title}`}
                            aria-controls="workspace-ai-panel"
                            aria-pressed={selected}
                            disabled={editDisabled}
                            onClick={onEdit}
                        >
                            <Pencil aria-hidden="true" />
                            {selected ? "已选中" : "修改"}
                        </Button>
                        <WorkspaceRefreshButton result={result} />
                    </div>
                )}
            </div>
            {missingDisplay ? (
                <p className="p-5 text-sm text-muted-foreground" role="status">
                    请在当前实例中注册展示组件 {component.display?.type} 并重新构建。
                </p>
            ) : (
                <WorkspaceQueryContent result={result} emptyMessage="未收到计数结果，请重新查询。">
                    {(rows) => {
                        const count = rows[0]?.count
                        if (rows.length !== 1 || !isCount(count)) {
                            return <p role="alert" className="p-5 text-sm text-destructive">服务端返回了无效的计数结果。</p>
                        }
                        return display ? display.render(count, component.display?.props) : <WorkspaceMetricValue value={count} />
                    }}
                </WorkspaceQueryContent>
            )}
        </section>
    )
}

function isCount(value: unknown): value is number | string {
    if (typeof value === "number") return Number.isSafeInteger(value) && value >= 0
    return typeof value === "string" && /^\d+$/.test(value)
}

export function InteractiveSingleValue({
    context,
    component,
    query,
    source,
}: {
    context: QueryContext
    component: Extract<DataComponent, { type: "detail" | "metric" }>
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
                        <WorkspaceDetailValues lookup={query.lookup} fields={query.fields} row={rows[0]!} />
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
            {(rows) => <WorkspaceDetailValues lookup={query.lookup} fields={query.fields} row={rows[0]!} />}
        </WorkspaceQueryContent>
    )
}

function useWorkspaceComponent({ datasourceId, document, savedVersion, scope }: QueryContext, componentId: string, params: WorkspaceRuntimeParams, enabled = true, pageInfo = false) {
    const client = useQueryClient()
    return useQuery({
        queryKey: [...workspaceResultsKey(datasourceId), scope, componentId, params],
        queryFn: async ({ signal }) => {
            if (!savedVersion) return previewWorkspaceComponent(document, componentId, params, signal, pageInfo)
            try {
                return await queryWorkspaceComponent(savedVersion, componentId, params, signal, pageInfo)
            } catch (error) {
                if (error instanceof ApiError && error.status === 409) {
                    void client.invalidateQueries({ queryKey: workspaceListQuery.queryKey })
                }
                throw error
            }
        },
        retry: false,
        enabled,
        staleTime: 0,
    })
}
