import { reservedConditions } from "@shared/schemas/workspace-blocks/table-views"
import type { WorkspaceControl, WorkspaceQuery, WorkspaceRuntimeParams } from "@shared/schemas/workspace"
import { blockRegistry } from "@/components/workspace-blocks/registry"
import { checkDisplayFormula } from "@/services/api/display-formula"
import { useTableState, type TableBlockProps } from "@/components/workspace-blocks/table"
import { WorkspaceDetailValues } from "@/components/workspace-blocks/detail/detail-block"
import { WorkspaceQueryContent } from "@/components/workspace-blocks/shared/query-content"
import type { BlockConfig } from "@/components/workspace-blocks/shared/types"
import type { Controls } from "@/components/workspace-blocks/shared/control-values"
import { useTablePage } from "./use-table-page"
import { useWorkspaceComponent, type QueryContext } from "./use-workspace-component"
import { ExportPage } from "./export-page"
import { NoteActionRows } from "./note-action-rows"
import { RefundActionRows } from "./refund-action-rows"

type TableBinding = Pick<TableBlockProps, "component" | "query" | "source" | "relatedRows" | "parent" | "parentTitle"> & {
    context: QueryContext
    link?: WorkspaceRuntimeParams["link"]
    commitTable?: (table: BlockConfig<"table">) => void
    enabledActionIds?: string[]
    sharedValues: Controls
    localControls: WorkspaceControl[]
    offset: number
    onPage: (offset: number) => void
    linkedDetail?: { component: BlockConfig<"detail">; query: WorkspaceQuery; context: QueryContext }
}

export function BoundTable({
    context, link, enabledActionIds, sharedValues, localControls, offset, onPage, linkedDetail, ...view
}: TableBinding) {
    const { component, query, parent, relatedRows } = view
    const initialOrder = query.orderBy && query.fields.includes(query.orderBy.field) ? query.orderBy : undefined
    const fixed = context.scope.kind === "version"
        ? context.scope.filterCounts?.find(({ id }) => id === query.id)?.count : undefined
    const state = useTableState(localControls, sharedValues, offset, onPage, initialOrder, component.views,
        reservedConditions(fixed ?? query.filters.length, component.controls))
    const { params } = state
    const { result, pagination, displayed } = useTablePage(context, component.id, parent ? { ...params, parent } : link ? { ...params, link } : params,
        onPage, !component.rowsFrom || Boolean(parent))
    const ready = !displayed.table && result.status === "ready" && !result.pending && !result.retained && result.rows.length > 0
    const actions = context.scope.kind !== "version" && context.document.version === 2
        ? context.document.actions?.filter((action) => action.trigger.componentId === component.id)
        : undefined
    const note = actions?.find((action) => action.operation === "support.note.update")
    const pageExport = actions?.find((action) => action.operation === "file.export")
    const refund = actions?.find((action) => action.operation === "refund.request")
    const keyField = note?.keyField ?? refund?.keyField
    const owner = component.rowsFrom && context.document.version === 2
        ? context.document.components.find((c) => c.id === component.rowsFrom?.componentId) : undefined

    return (
        <blockRegistry.table
            {...view}
            parentKeyTransformed={owner?.type === "table" && owner.transforms?.some((b) => b.target === component.rowsFrom?.keyField)}
            formula={context.scope.kind !== "version" && view.commitTable ? {
                compile: checkDisplayFormula,
                templates: component.columns?.flatMap(({ field, label, displayPlan, hidden }) =>
                    !hidden && displayPlan ? displayPlan.rules.map((rule, i) => ({
                        label: `${label ?? field} · 规则 ${i + 1}`, rule,
                    })) : []) ?? [],
            } : undefined}
            storageKey={context.scope.kind === "saved"
                ? JSON.stringify([context.scope.version.id, component.id, query.datasourceId, query.table]) : undefined}
            result={context.document.components.some((c) => c.type === "chart" && c.links?.includes(component.id))
                ? { ...result, transformControl: undefined } : result}
            pagination={pagination}
            displayed={displayed}
            state={state}
            toolbar={(page) => displayed.table && (refund || pageExport || note) ? (
                <p className="text-xs text-muted-foreground">当前查询条件不支持业务操作。请恢复默认查询后再操作。</p>
            ) : pageExport && (
                <ExportPage
                    actionId={pageExport.id}
                    page={page}
                    context={context}
                    query={query}
                    params={displayed}
                    enabledActionIds={enabledActionIds}
                    ready={ready}
                />
            )}
            rowActions={keyField ? {
                keyField,
                render: (renderRows) => (
                    <NoteActionRows
                        context={context}
                        table={query.table}
                        binding={note}
                        keyTransformed={component.transforms?.some((item) => item.target === note?.keyField) === true}
                        enabledActionIds={enabledActionIds}
                        onUpdated={() => relatedRows?.select()}
                    >
                        {(noteButton) => (
                            <RefundActionRows context={context} query={query} params={displayed} binding={refund}
                                keyTransformed={component.transforms?.some((item) => item.target === refund?.keyField) === true}
                                enabledActionIds={enabledActionIds} ready={ready}>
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
                        component={linkedDetail.component}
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
    component,
    query,
    rowKey,
}: {
    context: QueryContext
    component: BlockConfig<"detail">
    query: WorkspaceQuery
    rowKey: string | number
}) {
    const result = useWorkspaceComponent(context, component.id, { rowKey })
    return (
        <>
        {result.transformControl}
        <WorkspaceQueryContent result={result} emptyMessage="这条记录已不存在或不在当前范围内。">
            {(rows) => <WorkspaceDetailValues component={component} result={result} lookup={query.lookup} fields={query.fields} row={rows[0]!} />}
        </WorkspaceQueryContent>
        </>
    )
}
