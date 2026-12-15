import { useState } from "react"
import { reservedConditions } from "@shared/schemas/workspace-blocks/table-views"
import type { TableSummary } from "@shared/schemas/table-query"
import type { WorkspaceControl, WorkspaceQuery } from "@shared/schemas/workspace"
import { blockRegistry } from "@/components/workspace-blocks/registry"
import { useTableState, type TableBlockProps } from "@/components/workspace-blocks/table"
import { WorkspaceDetailValues } from "@/components/workspace-blocks/detail/detail-block"
import { WorkspaceQueryContent } from "@/components/workspace-blocks/shared/query-content"
import type { BlockConfig } from "@/components/workspace-blocks/shared/types"
import type { Controls } from "@/components/workspace-blocks/shared/control-values"
import { useWorkspaceComponent, type QueryContext } from "./use-workspace-component"
import { ExportPage } from "./export-page"
import { NoteActionRows } from "./note-action-rows"
import { RefundActionRows } from "./refund-action-rows"

type TableBinding = Pick<TableBlockProps, "component" | "query" | "source" | "relatedRows" | "parent" | "parentTitle"> & {
    context: QueryContext
    commitTable?: (table: BlockConfig<"table">) => void
    enabledActionIds?: string[]
    sharedValues: Controls
    localControls: WorkspaceControl[]
    offset: number
    onPage: (offset: number) => void
    linkedDetail?: { component: BlockConfig<"detail">; query: WorkspaceQuery; context: QueryContext }
}

export function BoundTable({
    context, enabledActionIds, sharedValues, localControls, offset, onPage, linkedDetail, ...view
}: TableBinding) {
    const { component, query, parent, relatedRows } = view
    const initialOrder = query.orderBy && query.fields.includes(query.orderBy.field) ? query.orderBy : undefined
    const fixed = context.scope.kind === "version"
        ? context.scope.filterCounts?.find(({ id }) => id === query.id)?.count : undefined
    const state = useTableState(localControls, sharedValues, offset, onPage, initialOrder, component.views,
        reservedConditions(fixed ?? query.filters.length, component.controls))
    const { params } = state
    const result = useWorkspaceComponent(context, component.id, parent ? { ...params, parent } : params, {
        pageInfo: true,
        enabled: !component.rowsFrom || Boolean(parent),
    })
    const [summary, setSummary] = useState<TableSummary>()
    const totals = useWorkspaceComponent(context, component.id, {
        controls: params.controls, parent, table: { ...params.table, pageSize: undefined, sorts: undefined, summary },
    }, { pageInfo: true, enabled: !!summary && result.status === "ready" && !result.refreshing })
    const actions = context.scope.kind !== "version" && context.document.version === 2
        ? context.document.actions?.filter((action) => action.trigger.componentId === component.id)
        : undefined
    const note = actions?.find((action) => action.operation === "support.note.update")
    const pageExport = actions?.find((action) => action.operation === "file.export")
    const refund = actions?.find((action) => action.operation === "refund.request")
    const keyField = note?.keyField ?? refund?.keyField

    return (
        <blockRegistry.table
            {...view}
            storageKey={context.scope.kind === "saved"
                ? JSON.stringify([context.scope.version.id, component.id, query.datasourceId, query.table]) : undefined}
            result={result}
            state={state}
            summary={summary}
            totals={summary ? totals : undefined}
            onSummary={setSummary}
            toolbar={(page) => params.table && (refund || pageExport || note) ? (
                <p className="text-xs text-muted-foreground">当前查询条件不支持业务操作。请恢复默认查询后再操作。</p>
            ) : pageExport && (
                <ExportPage
                    actionId={pageExport.id}
                    page={page}
                    context={context}
                    query={query}
                    params={params}
                    enabledActionIds={enabledActionIds}
                    ready={result.status === "ready" && !result.refreshing && result.rows.length > 0}
                />
            )}
            rowActions={keyField && !params.table ? {
                keyField,
                render: (renderRows) => (
                    <NoteActionRows
                        context={context}
                        table={query.table}
                        binding={note}
                        enabledActionIds={enabledActionIds}
                        onUpdated={() => relatedRows?.select()}
                    >
                        {(noteButton) => (
                            <RefundActionRows context={context} query={query} params={params} binding={refund} enabledActionIds={enabledActionIds}>
                                {(refundButton) => renderRows((row) => <>{noteButton?.(row)}{refundButton?.(row)}</>)}
                            </RefundActionRows>
                        )}
                    </NoteActionRows>
                ),
            } : undefined}
            detail={linkedDetail?.component.rowFrom && {
                title: linkedDetail.component.title,
                keyField: linkedDetail.component.rowFrom.keyField,
                render: (rowKey) => (
                    <WorkspaceRowDetail
                        context={linkedDetail.context}
                        componentId={linkedDetail.component.id}
                        query={linkedDetail.query}
                        rowKey={rowKey}
                    />
                ),
            }}
        />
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
