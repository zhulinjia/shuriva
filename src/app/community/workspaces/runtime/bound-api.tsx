import { TransformControl } from "./transforms/control"
import { useRuntimeGeneration, useTransformDisplay } from "./transforms/use-display"
import { useState } from "react"
import { useQuery } from "@tanstack/react-query"
import type { ApiCapability } from "@shared/schemas/api-source"
import type { WorkspaceQuery } from "@shared/schemas/workspace"
import { Button } from "@/components/ui/button"
import { NativeSelect } from "@/components/ui/native-select"
import { QueryBlock } from "@/components/workspace-blocks/shared/query-content"
import { useBlockStatus } from "@/components/workspace-blocks/shared/block-status"
import type { BlockConfig, BlockResult } from "@/components/workspace-blocks/shared/types"
import { blockRegistry } from "@/components/workspace-blocks/registry"
import { WorkspaceTable } from "@/components/workspace-blocks/table"
import { ColumnSettings, useTableLayout } from "@/components/workspace-blocks/table/columns"
import { tableDecisions } from "@/components/workspace-blocks/table/cells/display-page"
import { getDatasourceSchema } from "@/services/api/datasources"
import { schemaQueryKey } from "../../queries"
import type { QueryContext } from "./use-workspace-component"
import { ApiQueryForm } from "./api-inputs"
import type { ApiRawValues } from "./api-values"
import { useApiPage, type ApiPage } from "./api-page"
import { incomplete, singleResultIssue } from "@shared/api-result"

type Props = {
    component: BlockConfig<"table" | "detail" | "metric" | "chart">
    query: WorkspaceQuery
    source?: string
    context: QueryContext
}

function ApiPagination({ page, capability, maxSize }: { page: ApiPage; capability: ApiCapability; maxSize: number }) {
    const { data, size, index, move, next, restart } = page
    if (!data || capability.pagination === "none") return null
    const sizes = [...new Set([10, 20, 50, 100, maxSize].filter(value => value <= maxSize))]
    return <fieldset className="flex flex-wrap items-center gap-2 text-xs" disabled={page.busy || page.editing}>
        <span>第 {index} 页{data.total !== undefined && !data.partial && !data.truncated && ` · 共 ${data.total} 条`}</span>
        {sizes.length > 1 && <NativeSelect aria-label="每页条数" value={size} onChange={event => restart({ size: Number(event.target.value) })}>
            {sizes.map(value => <option key={value} value={value}>每页 {value} 条</option>)}
        </NativeSelect>}
        <Button type="button" size="sm" variant="outline" disabled={index <= 1} onClick={() => move(false)}>上一页</Button>
        <Button type="button" size="sm" variant="outline" disabled={!next} onClick={() => move(true)}>下一页</Button>
    </fieldset>
}

function ApiTable({ component, query, source, result, page, capability }: Pick<Props, "query" | "source"> & {
    component: BlockConfig<"table">; result: BlockResult; page: ApiPage; capability: ApiCapability
}) {
    const layout = useTableLayout(query.fields, component.columns)
    const decisions = tableDecisions(component, result)
    const history = !!result.history
    return <QueryBlock id={component.id} title={component.title} query={query} result={result} source={source}
        actions={!history && <ColumnSettings layout={layout} />}>
        {rows => !layout.visible.length ? <p className="p-4 text-sm">没有显示的列，请在列设置中选择字段。</p> :
            <WorkspaceTable fields={query.fields} columns={component.columns} rows={rows} layout={layout}
                decisions={decisions} history={history} rowKeyField={capability.identity}
                disabledSorts={query.fields.filter(key => !capability.sort.includes(key))}
                orderBy={page.sort} onSort={sort => page.restart({ sort })} busy={page.busy || page.editing}
                pageKey={JSON.stringify([page.index, page.sort, page.size])} />}
    </QueryBlock>
}

function ApiResult({ component, query, source, context, capability, values, change }: Props & {
    capability: ApiCapability; values: ApiRawValues; change: (next: ApiRawValues) => void
}) {
    const limit = Math.min(query.limit, 200)
    const table = component.type === "table"
    const history = context.scope.kind === "version"
    const page = useApiPage(context, component.id, capability, limit, Object.values(values).some(Boolean))
    const { data, busy, editing, failure } = page
    const incompleteData = data && incomplete(data, capability)
    const problem = data && (component.type === "metric" || component.type === "detail")
        ? singleResultIssue(data, capability) : !table && incompleteData
            ? "接口结果不完整或还有分页，无法展示完整结果。请缩小范围或改用表格。" : undefined
    const fresh = !busy && !editing && !problem && !failure ? data : undefined
    const epoch = useRuntimeGeneration(!!component.transforms?.length)
    const display = useTransformDisplay(context, component.id, epoch, fresh?.rows, fresh?.transformRead)
    const result: BlockResult = {
        transforms: display?.fields, transformScope: component.transforms?.length ? epoch : undefined,
        transformControl: <TransformControl context={context} componentId={component.id} params={{}} display={display}
            ready={!!fresh?.transformRead} apiPage={fresh} updatedAt={page.updatedAt} refresh={async () => fresh?.transformRead} />,
        queryControls: <div className="grid min-w-0 gap-2 border-b px-4 py-2 max-[880px]:px-3">
            <ApiQueryForm inputs={capability.inputs} busy={busy} applied={!!data && !editing} values={values} change={change}
                edited={page.edit} submit={page.submit} />
            {table && <ApiPagination page={page} capability={capability} maxSize={limit} />}
            {busy && data && <p role="status" className="text-xs text-muted-foreground">正在更新，暂时显示上次结果。</p>}
            {data && editing && <p role="status" className="text-xs text-muted-foreground">参数已修改，当前仍显示上次结果。</p>}
            {table && data && (data.partial || data.truncated) && <p role="alert" className="text-xs text-warning">
                {data.truncated ? "接口返回超过读取上限，结果已截断。请缩小范围。" : "仅部分字段返回，结果不完整。"}
            </p>}
        </div>,
        rows: problem ? [] : data?.rows ?? [],
        emptyMessage: !data && !failure ? "点击读取数据后才会请求此接口。" : undefined,
        history,
        hasMore: !!incompleteData,
        status: busy && !data ? "loading" : failure || problem ? "error" : "ready",
        pending: busy, refreshing: busy && !!data, refresh: () => page.restart({}),
        failure: problem ? { message: problem, retryable: false } : failure,
    }
    useBlockStatus(!history ? undefined : page.stale ? "stale" : busy || display?.pending ? "loading" : failure || problem || display && !display.verified ? "failed" : "ready")
    switch (component.type) {
        case "table": return <ApiTable {...{ component, query, source, result, page, capability }} />
        case "metric": return <blockRegistry.metric {...{ component, query, source, result }} />
        case "detail": return <blockRegistry.detail {...{ component, query, source, result }} />
        case "chart": return <blockRegistry.chart {...{ component, query, source, result }} readOnly={history} />
    }
}

export default function BoundApi(props: Props) {
    const { query, context, component } = props
    // Keep local inputs through an autosave. Never transfer rows, cursors or automatic requests to a new revision.
    const [values, change] = useState<ApiRawValues>({})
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
    </section>
    return <ApiResult key={JSON.stringify(context.scope)} {...props} capability={capability} values={values} change={change} />
}
