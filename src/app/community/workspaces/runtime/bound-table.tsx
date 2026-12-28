import { browserSession } from "@/services/api/session-lifecycle"
import { QueryInspector } from "@/components/workspace-blocks/shared/query-inspector"
import { EditTargetButton } from "@/components/workspace-blocks/shared/edit-target"
import { RecordActions } from "../database/record-actions"
import { reservedConditions } from "@shared/schemas/workspace-blocks/table-views"
import { chartLinkBudget, type WorkspaceQuery, type WorkspaceRuntimeParams } from "@shared/schemas/workspace"
import { blockRegistry } from "@/components/workspace-blocks/registry"
import { checkDisplayFormula } from "@/services/api/display-formula"
import { hasDisplayOverride } from "@/components/workspace-blocks/table/record-key"
import { useTableState, type TableBlockProps, type TableQueryState } from "@/components/workspace-blocks/table"
import { WorkspaceDetailValues } from "@/components/workspace-blocks/detail/detail-block"
import { WorkspaceQueryContent, WorkspaceSource } from "@/components/workspace-blocks/shared/query-content"
import type { BlockConfig } from "@/components/workspace-blocks/shared/types"
import { actionPage } from "./action-page"
import { useTablePage } from "./use-table-page"
import { usePageFilterOutputs } from "./page-filter-outputs"
import { tableReadParams } from "./workspace-events"
import { workflowPageParams } from "./workflow-page"
import { useWorkspaceComponent, type QueryContext } from "./use-workspace-component"
import { ExportPage } from "./export-page"
import { TableExport } from "./table-export"
import { NoteActionRows } from "./note-action-rows"
import { RefundActionRows } from "./refund-action-rows"

type TableBinding = Pick<TableBlockProps, "component" | "query" | "source" | "relatedRows" | "parent" | "parentTitle"> & {
    context: QueryContext
    link?: WorkspaceRuntimeParams["link"]
    commitTable?: (table: BlockConfig<"table">) => void
    enabledActionIds?: string[]
    tableExportsEnabled: boolean
    offset: number
    tableQuery?: TableQueryState
    onQuery: (next: TableQueryState) => void
    onPage: (offset: number) => void
    linkedDetail?: { component: BlockConfig<"detail">; query: WorkspaceQuery; context: QueryContext }
}

function bindTableActions(
    { context, component, query, relatedRows, enabledActionIds, tableExportsEnabled }: TableBinding,
    request: WorkspaceRuntimeParams,
    { result, displayed }: ReturnType<typeof useTablePage>,
): Pick<TableBlockProps, "formActions" | "toolbar" | "rowActions" | "exportControl"> & { hasActions: boolean } {
    const actionScope = actionPage(request, result)
    const workflow = workflowPageParams(displayed)
    const pageReady = result.status === "ready" && !result.pending && !result.retained
    const ready = !!workflow && pageReady && result.rows.length > 0
    const actions = context.scope.kind !== "version"
        ? context.document.actions?.filter((action) => action.trigger.componentId === component.id)
        : undefined
    const note = actions?.find((action) => action.operation === "support.note.update")
    const pageExport = actions?.find((action) => action.operation === "file.export")
    const refund = actions?.find((action) => action.operation === "refund.request")
    const keyField = note?.keyField ?? refund?.keyField
    const version = !pageExport && tableExportsEnabled && context.scope.kind === "saved" ? context.scope.version : undefined
    const form = component.form

    return {
        hasActions: !!actions?.length,
        exportControl: version ? page => <TableExport page={page} component={component}
            workspaceId={version.id} query={{ revision: version.revision, componentId: component.id, params: request }}
            ready={pageReady && !!page.rows.length} updatedAt={result.updatedAt} /> : undefined,
        formActions: form ? (page, render) => {
            if (context.scope.kind !== "saved" || !enabledActionIds) {
                return render(<span className="text-caption text-muted-foreground">工作台保存完成后可操作记录</span>)
            }
            return <RecordActions config={form} page={actionScope} fullPage={page.fullPage} allowRowEdit={page.allowRowEdit}
                binding={{ workspace: context.scope.version, componentId: component.id, datasourceId: context.datasourceId }}
                canPrefill={form.fields.every(({ field }) => field === form.keyField || page.visibleFields.includes(field) &&
                    !hasDisplayOverride(component, field))}
                selected={page.selected.map(index => page.rows[index]!)}>
                {render}
            </RecordActions>
        } : undefined,
        toolbar: (page) => !workflow && (refund || note || page.fullPage && pageExport) ? (
            <p className="text-xs text-muted-foreground">当前查询条件不支持业务操作。请清除搜索、筛选或多列排序后再试。</p>
        ) : workflow && page.fullPage && pageExport && (
            <ExportPage actionId={pageExport.id} page={page} context={context} query={query}
                params={workflow} enabledActionIds={enabledActionIds} ready={ready} />
        ),
        rowActions: keyField ? {
            keyField: workflow && keyField,
            render: (renderRows, hideKey) => (
                <NoteActionRows
                    context={context}
                    table={query.table}
                    binding={note}
                    page={workflow ? actionScope : undefined}
                    keyTransformed={hideKey || hasDisplayOverride(component, note?.keyField)}
                    enabledActionIds={enabledActionIds}
                    onUpdated={() => relatedRows?.select()}
                >
                    {(noteButton) => (
                        <RefundActionRows context={context} query={query} params={workflow} binding={refund}
                            keyTransformed={hideKey || hasDisplayOverride(component, refund?.keyField)}
                            enabledActionIds={enabledActionIds} ready={ready}>
                            {(refundButton) => renderRows(workflow ? (row) => <>{noteButton?.(row)}{refundButton?.(row)}</> : undefined)}
                        </RefundActionRows>
                    )}
                </NoteActionRows>
            ),
        } : undefined,
    }
}

export function BoundTable(props: TableBinding) {
    const { context, link, enabledActionIds: _actions, tableExportsEnabled: _exports, offset, onPage, tableQuery, onQuery, linkedDetail, ...view } = props
    const { component, query, parent } = view
    const initialOrder = query.orderBy && query.fields.includes(query.orderBy.field) ? query.orderBy : undefined
    const fixed = context.scope.kind === "version"
        ? context.scope.filterCounts.find(({ id }) => id === query.id)?.count : undefined
    const state = useTableState(component.controls ?? [], context.filters, offset, onPage, tableQuery, onQuery, initialOrder, component.views,
        reservedConditions(reservedConditions(fixed ?? query.filters.length, component.pageFilters), component.controls)
            + chartLinkBudget(context.document, component.id))
    const { params } = state
    const request = tableReadParams(params, parent, link)
    const page = useTablePage(context, component.id, request,
        onPage, !component.rowsFrom || Boolean(parent))
    const { result, pagination, displayed } = page
    usePageFilterOutputs(component, result.failure ? undefined : result.filterOptions)
    const { hasActions, formActions, toolbar, rowActions, exportControl } = bindTableActions(props, request, page)
    const owner = component.rowsFrom
        ? context.document.components.find((c) => c.id === component.rowsFrom?.componentId) : undefined
    // The child cannot tell if a card's key was omitted or temporarily hidden by its parent.
    const hideParentKey = owner?.type === "table" && (hasDisplayOverride(owner, component.rowsFrom?.keyField) ||
        owner.recordView?.kind === "cards" || owner.recordView?.kind === "list")

    return (
        <blockRegistry.table
            {...view}
            parentKeyTransformed={context.scope.kind === "version" || hideParentKey}
            formula={context.scope.kind !== "version" && view.commitTable ? {
                compile: checkDisplayFormula,
                templates: component.columns?.flatMap(({ field, label, displayPlan, hidden }) =>
                    !hidden && displayPlan ? displayPlan.rules.map((rule, i) => ({
                        label: `${label ?? field} · 规则 ${i + 1}`, rule,
                    })) : []) ?? [],
            } : undefined}
            storageKey={context.scope.kind === "saved"
                ? JSON.stringify([context.scope.version.id, component.id, query.datasourceId, query.table]) : undefined}
            savedRevision={context.scope.kind === "saved" ? context.scope.version.revision : undefined}
            selectionScope={context.scope.kind === "saved" && !component.rowsFrom && !component.subview &&
                !component.form && !component.transforms?.length && !hasActions && !result.failure &&
                (result.status === "loading" || result.status === "ready") ? {
                    key: JSON.stringify([browserSession.generation, context.scope.version.id, component.id, request,
                        ...(result.dayRevision ? [result.dayRevision] : [])]),
                    revision: context.scope.version.revision,
                } : undefined}
            result={result}
            pagination={pagination}
            displayed={displayed}
            state={state}
            formActions={formActions}
            toolbar={toolbar}
            exportControl={exportControl}
            rowActions={rowActions}
            detail={linkedDetail?.component.rowFrom && {
                title: linkedDetail.component.title,
                keyField: linkedDetail.component.rowFrom.keyField,
                render: (rowKey) => (
                    <WorkspaceRowDetail
                        context={linkedDetail.context}
                        component={linkedDetail.component}
                        query={linkedDetail.query}
                        rowKey={rowKey}
                        link={displayed.link}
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
    link,
}: {
    context: QueryContext
    component: BlockConfig<"detail">
    query: WorkspaceQuery
    rowKey: string | number
    link?: WorkspaceRuntimeParams["link"]
}) {
    const result = useWorkspaceComponent(context, component.id, { rowKey, link })
    return (
        <>
        <div className="flex flex-wrap items-center justify-between gap-2">
            <WorkspaceSource source={[context.sourceName, query.table].filter(Boolean).join(" · ")} />
            <div className="ml-auto flex items-center">
                <EditTargetButton id={component.id} title={component.title} />
                {result.transformControl}
                <QueryInspector title={component.title} result={result} />
            </div>
        </div>
        <WorkspaceQueryContent result={result} emptyMessage="这条记录已不存在或不在当前范围内。">
            {(rows) => <WorkspaceDetailValues component={component} result={result} fields={query.fields} row={rows[0]!} />}
        </WorkspaceQueryContent>
        </>
    )
}
