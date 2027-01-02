import { useRuntimeGeneration, useTransformDisplay } from "./transforms/use-display"
import { ApiRepairContext } from "../api-actions/review-bindings"
import { useContext, useLayoutEffect, useState, useSyncExternalStore } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import type { ApiCapability } from "@shared/schemas/api-source"
import type { WorkspaceRuntimeParams } from "@shared/schemas/workspace"
import { Button } from "@/components/ui/button"
import { useBlockStatus } from "@/components/workspace-blocks/shared/block-status"
import type { BlockConfig, BlockResult } from "@/components/workspace-blocks/shared/types"
import { blockRegistry } from "@/components/workspace-blocks/registry"
import { interval } from "@/components/workspace-blocks/chart/calendar"
import type { ChartProps } from "@/components/workspace-blocks/chart/chart-block"
import { chartComparison, comparisonRead } from "@/components/workspace-blocks/chart/comparison"
import { useChartTime } from "./use-chart-time"
import { getDatasourceSchema } from "@/services/api/datasources"
import { schemaQueryKey } from "../../queries"
import { ApiQueryForm } from "./api-inputs"
import { observeServerCalendar, serverCalendar } from "@/services/api/server-calendar"
import { followsCalendar } from "./workspace-filter-state"
import type { ApiForm } from "./workspace-components"
import type { ApiRawValues } from "./api-values"
import { useApiComparison, useApiPage, type ApiSnapshot } from "./api-page"
import { useBoundTableState, type BoundTableState } from "./use-table-page"
import { usePageFilterOutputs } from "./page-filter-outputs"
import { inspectionReader, useTransformControl } from "./use-workspace-component"
import { TableExport } from "./table-export"
import { tableReadParams } from "./workspace-events"

type Props = Omit<BoundTableState, "component"> & {
    component: BlockConfig<"table" | "detail" | "metric" | "chart" | "count">
    source?: string
    form?: ApiForm
    updateForm?: (form: ApiForm) => void
    tableExportsEnabled: boolean
    ownerSnapshot?: ApiSnapshot
    onSnapshot?: (snapshot?: ApiSnapshot) => void
    link?: WorkspaceRuntimeParams["link"]
    onPoint?: (params: NonNullable<WorkspaceRuntimeParams["link"]>, label: string) => void
    commitBlock?: (component: BlockConfig<"table" | "chart">) => void
}

type ReadProps = Props & {
    capability: ApiCapability
    values: ApiRawValues
    change: (next: ApiRawValues) => void
}

function useApiResult(props: ReadProps, runtime: WorkspaceRuntimeParams, ready = true) {
    const { component, query, context, capability, values, change, ownerSnapshot } = props
    const client = useQueryClient()
    const table = component.type === "table"
    const history = context.scope.kind === "version"
    const [controls, setControls] = useState<HTMLDivElement | null>(null)
    const epoch = useRuntimeGeneration(!!component.transforms?.length)
    const page = useApiPage(props, component.id, runtime, controls, ready, epoch)
    const { data, busy, editing, failure, retained } = page
    const clock = useSyncExternalStore(observeServerCalendar, serverCalendar)
    const rolled = !ownerSnapshot && !history && data?.evaluatedDay && clock.today && clock.today !== data.evaluatedDay &&
        followsCalendar(context.document, component, runtime)
    // A display limit is not an upstream failure. Shared charts handle hasMore and pause full-set analysis.
    const problem = data && !table && (data.partial || data.truncated)
        ? "接口结果不完整，无法展示完整结果。请缩小范围或改用表格。" : undefined
    const fresh = !retained && !problem && !failure ? data : undefined
    const display = useTransformDisplay(context, component.id, epoch, fresh?.rows, fresh?.transformRead,
        fresh && component.type === "chart" ? page.frame : undefined, page.previewConfirmed)
    const showSubmit = !page.unapplied && !failure?.retryable && (!page.autoRefreshKey || editing || !!failure || !!problem)
    const result: BlockResult = {
        inspection: !history && fresh ? {
            query, sourceName: context.sourceName,
            read: inspectionReader(client, context, component.id, runtime, table || component.type === "chart" ? "page" : "rows",
                fresh.calendar?.anchor),
        } : undefined,
        defaultSorts: data?.defaultSorts, sourceUpdatedAt: data?.receivedAt, filterOptions: data?.filterOptions, autoRefreshKey: page.autoRefreshKey, refreshPaused: editing || page.unapplied || page.expired && !!ownerSnapshot,
        transforms: display?.fields, transformScope: component.transforms?.length ? epoch : undefined,
        ...useTransformControl({ context, componentId: component.id, params: runtime, display, ready: !!fresh?.transformRead,
            readSnapshot: page.readSnapshot, updatedAt: page.updatedAt, refresh: page.refreshDisplay }),
        queryControls: <div ref={setControls} className="grid min-w-0 gap-2 border-b px-4 py-2 empty:hidden max-[880px]:px-3">
            {!ownerSnapshot && (showSubmit || !!capability.inputs.length) &&
                <ApiQueryForm inputs={capability.inputs} busy={busy} showSubmit={showSubmit} applied={!!data && !editing} values={values} change={change}
                    edited={page.edit} submit={page.submit} />}
            {busy && <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                <span role="status">{page.preparing ? "正在从接口补齐数据，可取消。" : data ? "正在更新，暂时显示上次结果。" : "正在加载接口数据…"}</span>
                {(!ownerSnapshot || data) && <Button type="button" size="xs" variant="outline" onClick={page.cancel}>取消读取</Button>}
            </div>}
            {page.unapplied && <div className="flex items-center gap-2 text-xs text-muted-foreground">
                <span role="status">已取消读取，仍显示上次结果。</span>
                <Button type="button" size="xs" variant="outline" onClick={() => page.refresh()}>应用当前条件</Button>
            </div>}
            {rolled && !page.expired && <div role="status" className="text-xs text-muted-foreground">
                当前快照仍按 {data.evaluatedDay} 计算时段。
                <Button type="button" size="xs" variant="link" disabled={busy || editing || !!failure || !!retained}
                    onClick={() => page.refresh()}>按今天重新读取</Button>
            </div>}
            {data?.receivedAt && !page.autoRefreshKey && !page.expired && <span className="text-xs text-muted-foreground">
                接口最近取数 {new Date(data.receivedAt).toLocaleString()}
            </span>}
            {page.operationError && <div role="alert" className="text-xs text-warning">{page.operationError.message}
                {page.operationError.rebuild && <Button type="button" size="xs" variant="link"
                    onClick={() => page.refresh()}>重新读取当前页</Button>}
            </div>}
            {data && editing && <p role="status" className="text-xs text-muted-foreground">当前仍显示上次结果，请重新读取以应用参数和筛选。</p>}
            {table && data && (data.partial || data.truncated) && <p role="alert" className="text-xs text-warning">
                {data.partial ? "仅部分字段返回，结果不完整。" : data.unknownEnd
                    ? "接口未提供可靠的分页结束信息，只显示已读取的记录。" : "接口返回超过读取上限，结果已截断。请缩小范围。"}
            </p>}
        </div>,
        retainOnFailure: !table && !!data && !!failure?.transient && !problem && !page.expired,
        rows: problem || page.expired ? [] : data?.rows ?? [],
        emptyMessage: !data && !failure && !busy ? "点击读取数据后才会请求此接口。" : undefined,
        history,
        hasMore: data?.hasMore ?? false,
        status: busy && (!data || page.expired) ? "loading" : failure || problem ? "error" : "ready",
        pending: busy || !!display?.pending, refreshing: busy && !!data, refresh: page.refresh, updatedAt: page.updatedAt,
        failure: failure ?? (problem ? { message: problem, retryable: false } : undefined),
    }
    useBlockStatus(!history ? undefined : page.stale ? "stale" : result.pending ? "loading" : failure || problem ? "failed" : !data ? "unread" : display && !display.verified ? "failed" : "ready")
    return { result, page, fresh }
}

function ApiTable(props: ReadProps & { component: BlockConfig<"table"> }) {
    const { component, query, context, source } = props
    const state = useBoundTableState(props)
    const { result, page } = useApiResult(props, tableReadParams(state.params, undefined, props.link))
    const { data, displayed, retained, inputs } = page
    usePageFilterOutputs(component, query, result, context.filters)
    const version = props.tableExportsEnabled && context.scope.kind === "saved" ? context.scope.version : undefined
    const api = data?.snapshotId && inputs && !data.partial && !data.truncated && !retained
        ? { snapshotId: data.snapshotId, inputs } : undefined
    return <blockRegistry.table component={component} query={query} source={source} commitTable={props.commitBlock}
        exportControl={version && api ? current => <TableExport page={current} component={component} workspaceId={version.id}
            onExpired={page.invalidate} prepareAll={!props.ownerSnapshot && page.tableOperation && data?.complete === false
                ? () => page.tableOperation?.("complete") : undefined} query={{ revision: version.revision, componentId: component.id, params: displayed, api }}
            ready={result.status === "ready" && !result.pending && !!current.rows.length} updatedAt={result.updatedAt} /> : undefined}
        storageKey={context.scope.kind === "saved"
            ? JSON.stringify([context.scope.version.id, component.id, query.datasourceId, query.table]) : undefined}
        savedRevision={context.scope.kind === "saved" ? context.scope.version.revision : undefined}
        state={state} displayed={displayed} result={{ ...result, retained: retained && !page.expired }}
        pagination={!page.expired && data ? {
            failed: false, loaded: data.loaded, continuous: data.continuous,
            totalFailed: data.totalFailed, onRetryTotal: page.tableOperation && (() => page.tableOperation?.("total")),
            total: data.partial || data.truncated ? undefined : data.total,
        } : undefined} />
}

function ApiChart({ context, page, ...props }: ChartProps & { context: ReadProps["context"]; page: ReturnType<typeof useApiPage> }) {
    const { component, query, time, result } = props
    const read = time && page.snapshot && !result.history && result.status === "ready" && result.rows.length && !result.hasMore && !query.offset
        ? comparisonRead(time, props.window, component.analysis?.comparison) : undefined
    const prior = useApiComparison(context, component.id, page, read?.params, result.transformScope ?? "")
    const paused = page.retained ? "当前显示上次结果，已暂停对比。" : undefined
    return <blockRegistry.chart {...props} {...chartComparison(component, query, time ?? {}, result, read, prior, paused)} />
}

function ApiResult(props: ReadProps) {
    const { component, query, context, source, onSnapshot, link, onPoint } = props
    const axis = useChartTime(component.type === "chart" ? component : undefined, query)
    const { result, page, fresh } = useApiResult(props, { controls: context.filters, link, chart: axis.chart }, axis.ready)
    const snapshotId = !result.history && fresh?.snapshotId
    const inputs = page.inputs
    useLayoutEffect(() => {
        if (!onSnapshot || !snapshotId || !inputs) return
        onSnapshot({ snapshotId, inputs })
        return () => onSnapshot(undefined)
    }, [onSnapshot, snapshotId, inputs])
    switch (component.type) {
        case "metric": return <blockRegistry.metric {...{ component, query, source, result }} />
        case "detail": return <blockRegistry.detail {...{ component, query, source, result }} />
        case "count": return <blockRegistry.count {...{ component, source, result }} />
        case "chart": {
            // Cancellation and pending reads retain the last successful rows with their own labels.
            const time = page.retained && page.displayed?.chart ? { fill: component.time?.fill, ...page.displayed.chart } : axis.time
            const window = axis.timed && page.data ? interval(time, page.data.calendar, page.data.grain) : undefined
            return <ApiChart {...{ component, query, source, result, context, page }} document={context.document}
                readOnly={result.history || page.retained} commitChart={props.commitBlock} onPoint={fresh ? onPoint : undefined}
                time={axis.timed ? time : undefined} onBudget={axis.onBudget} window={window} today={page.data?.calendar?.today}
                changeTime={axis.timed && !result.history && !page.retained ? next => axis.changeTime(next.clip ? next : { ...next, anchor: undefined }) : undefined} />
        }
    }
}

export default function BoundApi(props: Props) {
    const { query, context, component } = props
    // An already mounted API block must not start another automatic upstream read
    // after a layout save. Its previous snapshot remains tied to the old revision.
    const revision = context.scope.kind === "saved" ? context.scope.version.revision : undefined
    const layout = context.document.layout
    const [last, remember] = useState({ revision, layout, manual: false })
    if (revision !== undefined && revision !== last.revision) {
        const manual = last.revision !== undefined && JSON.stringify(last.layout) !== JSON.stringify(layout)
        remember({ revision, layout, manual })
    }
    // Keep local inputs through an autosave. Never transfer rows or automatic requests to a new revision.
    const repair = useContext(ApiRepairContext)
    const values = props.form?.values ?? {}
    const change = (next: ApiRawValues) => props.updateForm?.({ ...props.form, values: next })
    const id = query.datasourceId
    const schema = useQuery({ queryKey: schemaQueryKey(id), queryFn: ({ signal }) => getDatasourceSchema(id, signal), retry: false })
    const capability = schema.data?.tables.find(t => t.name === query.table)?.api
    const valid = !schema.isError && capability && capability.revision === query.api?.revision
    const pending = schema.isPending || !schema.isFetchedAfterMount && schema.isFetching
    useBlockStatus(context.scope.kind !== "version" ? undefined : pending ? "loading" : !valid ? "failed" : undefined)
    if (pending) return <p role="status" className="p-4 text-sm">正在读取接口配置…</p>
    if (!valid || !capability) return <section aria-label={component.title} className="rounded-lg border bg-card p-4 text-sm">
        <p role="alert">{component.title} · {schema.isError ? "无法读取接口配置。" : context.scope.kind === "version"
            ? "此版本的接口定义已失效。" : "接口已变更或不可用，请在「管理接口操作」中重新绑定。"}</p>
        <Button variant="outline" size="sm" className="mt-2" onClick={() => void schema.refetch()}>重新检查</Button>
        {repair && !schema.isError && context.scope.kind !== "version" &&
            <Button type="button" variant="link" size="sm" onClick={repair}>重新绑定接口</Button>}
    </section>
    if (component.subview && !props.ownerSnapshot) return <p role="alert">请在所属组件中重新打开明细。</p>
    const key = JSON.stringify([context.scope, props.ownerSnapshot?.snapshotId])
    const hold = last.manual && revision !== undefined && capability.automatic && !props.form && !props.ownerSnapshot
    const read = { ...props, capability, values, change, form: hold ? { values } : props.form }
    return <>
        {hold && <p role="status" className="text-caption text-muted-foreground">
            布局已更新。当前版本需手动读取「{component.title}」。
        </p>}
        {component.type === "table" ? <ApiTable key={key} {...read} component={component} /> : <ApiResult key={key} {...read} />}
    </>
}
