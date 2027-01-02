import { useEffect, useEffectEvent, useLayoutEffect, useState } from "react"
import { useQueryClient } from "@tanstack/react-query"
import type { ApiCapability, ApiValues } from "@shared/schemas/api-source"
import type { ApiComponentRequest, ApiPageResult } from "@shared/schemas/api-workspace"
import type { WorkspaceRuntimeParams } from "@shared/schemas/workspace"
import { chartFrame } from "@/components/workspace-blocks/chart/derived"
import type { BlockResult } from "@/components/workspace-blocks/shared/types"
import { readApiComponent } from "@/services/api/api-workspace"
import { ApiError } from "@/services/api/http"
import { reportRuntime } from "@/services/api/log-center"
import { clearWorkspaceSelections, onWorkspaceResultsReset, workspaceListQuery } from "../../queries"
import { getQueryFailure, inspectionReader, invalidatesSource, scopeRejected, type QueryContext } from "./use-workspace-component"
import { parseInputs, type ApiRawValues } from "./api-values"
import type { ApiForm } from "./workspace-components"
import { foreground } from "./transforms/runtime"
import { useTransformDisplay } from "./transforms/use-display"
import type { BoundTableState } from "./use-table-page"

export type ApiSnapshot = { snapshotId: string; inputs: ApiValues }
export type ApiPageData = ApiPageResult & { hasMore: boolean }
type Page = {
    read: ApiComponentRequest; epoch: string; data: ApiPageData; updatedAt: number; frame: ReturnType<typeof chartFrame>
    tableQuery: BoundTableState["tableQuery"]; filters: QueryContext["filters"]
}
type Binding = Pick<BoundTableState, "context" | "tableQuery" | "onPage" | "onQuery"> & {
    form?: ApiForm; updateForm?: (form: ApiForm) => void
    capability: ApiCapability; ownerSnapshot?: ApiSnapshot
}

function apiScope({ scope, document }: QueryContext): ApiComponentRequest["scope"] {
    if (scope.kind === "draft") return { kind: "draft", baseline: scope.baseline, document }
    return scope.kind === "version" ? { kind: "version", ...scope.version } : { kind: "saved", ...scope.version }
}

// Only the server knows which other readers shared a replaced snapshot.
const invalidations = new Set<(id: string) => void>()
function invalidateSnapshot(id: string | undefined) {
    if (id) for (const notify of invalidations) notify(id)
}

async function readPage(read: ApiComponentRequest, signal: AbortSignal, draftId: string | undefined, paged: boolean) {
    const data = await readApiComponent(read, signal, draftId).catch(error => {
        if (error instanceof ApiError && error.code === "api_snapshot_expired") invalidateSnapshot(read.snapshotId)
        throw error
    })
    invalidateSnapshot(data.replacedSnapshotId)
    const hasMore = data.more ?? (!data.partial && !data.truncated && paged && data.rows.length > 0)
    return { ...data, hasMore }
}

function pageFailure(error: unknown) {
    return error instanceof ApiError && error.status === 400 ? { message: error.message, retryable: false } : getQueryFailure(error)
}

function usePendingRead(pending: ApiComponentRequest | undefined, controls: HTMLDivElement | null,
    run: (read: ApiComponentRequest, signal: AbortSignal) => Promise<void>) {
    const start = useEffectEvent(run)
    useEffect(() => {
        if (!pending) return
        const controller = new AbortController()
        const { signal } = controller
        // Wait until a saved automatic block is visible. Manual reads always follow the user's click.
        if (pending.automatic) {
            if (!controls) return
            const observer = new IntersectionObserver(entries => {
                if (signal.aborted || !entries.some(entry => entry.isIntersecting)) return
                observer.disconnect()
                void start(pending, signal)
            })
            observer.observe(controls)
            return () => { observer.disconnect(); controller.abort() }
        }
        const timer = window.setTimeout(() => void start(pending, signal), 0)
        return () => { window.clearTimeout(timer); controller.abort() }
    }, [pending, controls])
}

// Only the mounted component holds submitted inputs and displayed rows. Remote paging belongs to the server.
export function useApiPage({ context, capability, ownerSnapshot, onPage, onQuery, tableQuery, form, updateForm }: Binding,
    componentId: string, runtime: WorkspaceRuntimeParams, controls: HTMLDivElement | null, ready: boolean, epoch: string) {
    const client = useQueryClient()
    const { scope, datasourceId } = context
    const draftId = scope.kind === "draft" && !scope.baseline ? scope.draftId : undefined
    const paged = capability.pagination !== "none"
    const automatic = !ownerSnapshot && scope.kind === "saved" && capability.automatic
    function request(inputs: ApiValues, automatic = false, refresh = false, snapshotId = ownerSnapshot?.snapshotId): ApiComponentRequest {
        return { scope: apiScope(context), params: { inputs }, componentId, automatic, runtime, refresh,
            snapshotId }
    }
    const [pending, load] = useState<ApiComponentRequest | undefined>(() => ownerSnapshot ? request(ownerSnapshot.inputs) :
        !form && automatic && !capability.inputs.some(input => input.required) ? request({}, true) : undefined)
    const [page, display] = useState<Page>()
    const [failed, fail] = useState<{ read: ApiComponentRequest; error: unknown }>()
    const [operationError, reportOperation] = useState<{ message: string; rebuild: boolean }>()
    const [editing, edit] = useState(false)
    const [expiredId, expire] = useState<string>()
    const displayedId = page?.data.snapshotId
    const expired = !!displayedId && expiredId === displayedId
    useLayoutEffect(() => {
        if (!displayedId) return
        function notify(id: string) {
            if (displayedId === id) expire(id)
        }
        invalidations.add(notify)
        return () => { invalidations.delete(notify) }
    }, [displayedId])
    const key = JSON.stringify(runtime)
    const [previous, remember] = useState(key)
    if (previous !== key) {
        remember(key)
        if (JSON.stringify(page?.read.runtime) !== key) reportOperation(undefined)
        const current = pending ?? page?.read ?? (ownerSnapshot && failed?.read)
        // Local controls cannot initiate a manual API read or submit edited HTTP inputs.
        if (current && !editing && (!expired || pending)) {
            fail(undefined)
            if (JSON.stringify(current.runtime) !== key) {
                // Regroup the displayed chart locally. A pending submit/refresh keeps its own inputs and intent.
                const cachedPage = page && (page.data.partial || page.data.truncated) &&
                    JSON.stringify({ ...page.read.runtime, offset: runtime.offset }) === key
                const snapshotId = pending && !pending.purpose ? pending.snapshotId :
                    runtime.chart || cachedPage ? page?.data.snapshotId : undefined
                load(request(current.params.inputs, pending?.automatic, pending?.refresh, snapshotId))
            }
        }
    }

    useLayoutEffect(() => onWorkspaceResultsReset((owner, id) => {
        if (client !== owner || id && id !== datasourceId) return
        load(undefined)
        display(undefined)
        reportOperation(undefined)
        fail(undefined)
    }), [client, datasourceId])

    // A rejected baseline invalidates the displayed data too. Keep the original main read for recovery.
    function rejectScope(error: unknown, read = page?.read) {
        if (!read || !scopeRejected(error)) return false
        if (error.code === "workspace_revision_conflict") {
            void client.invalidateQueries({ queryKey: workspaceListQuery.queryKey })
        }
        clearWorkspaceSelections(client, datasourceId, invalidatesSource(error) ? "source" : "results")
        fail({ read, error })
        return true
    }

    const changedInputs = !!page && !!pending && JSON.stringify(pending.params.inputs) !== JSON.stringify(page.read.params.inputs)
    usePendingRead(ready ? pending : undefined, controls, async (read, signal) => {
        try {
            const data = await readPage(read, signal, draftId, paged)
            if (signal.aborted) return
            reportOperation(undefined)
            if (read.purpose === "total") {
                display(previous => previous && previous.data.snapshotId === data.snapshotId
                    ? { ...previous, data: { ...previous.data, total: data.total, totalFailed: false } } : previous)
                return
            }
            // The requested page may have disappeared during a refresh. Reuse the new snapshot.
            if (read.runtime?.offset && !data.rows.length && !data.partial && !data.truncated && (!read.snapshotId || ownerSnapshot)) {
                onPage(0)
                load({ ...read, runtime: { ...read.runtime, offset: 0 }, refresh: false })
                return
            }
            if (updateForm && form && JSON.stringify(form.submitted) !== JSON.stringify(read.params.inputs)) {
                updateForm({ ...form, submitted: read.params.inputs })
            }
            display({ read, epoch, data, updatedAt: Date.now(), frame: chartFrame(runtime, data), tableQuery, filters: context.filters })
        } catch (problem) {
            if (signal.aborted) return
            if (read.automatic && read.refresh && read.scope.kind === "saved") {
                reportRuntime(read.scope, "auto_refresh_failure", read.componentId, problem instanceof ApiError ? problem.logRequestId : undefined)
            }
            if (rejectScope(problem, read)) return
            if (problem instanceof ApiError && problem.code === "api_page_unreachable" && !read.purpose && read.runtime?.offset) {
                onPage(page?.read.runtime?.offset ?? 0)
                if (page) reportOperation({ message: problem.message, rebuild: false })
                else fail({ read, error: problem })
                return
            }
            if (read.purpose && !(problem instanceof ApiError && problem.code === "api_snapshot_expired")) {
                reportOperation({ message: pageFailure(problem).message,
                    rebuild: problem instanceof ApiError && problem.code === "api_snapshot_incomplete" })
                return
            }
            if (changedInputs) edit(true)
            // Match the shared table's transient-only retention rule. An expired
            // snapshot retains its submitted inputs for explicit recovery only.
            if (!pageFailure(problem).transient && !(problem instanceof ApiError && problem.code === "api_snapshot_expired")) {
                display(undefined)
            }
            fail({ read, error: problem })
        } finally {
            if (!signal.aborted) load(current => current === read ? undefined : current)
        }
    })

    function submit(inputs: ApiValues) {
        if (pending || ownerSnapshot) return
        const previousInputs = page?.read.params.inputs ?? form?.submitted ?? {}
        const reset = JSON.stringify(inputs) !== JSON.stringify(previousInputs)
        if (reset && runtime.offset) onPage(0)
        fail(undefined)
        edit(false)
        load(request(inputs, false, !!page && !reset))
    }
    const changed = page && JSON.stringify(page.read.runtime) !== key
    const renewing = !!page?.data.transformRead && !!epoch && epoch !== page.epoch && foreground() &&
        !pending && !failed && !expired && !changed && !editing && scope.kind !== "version"
    if (renewing && displayedId) load(request(page.read.params.inputs, false, false, displayedId))
    const retained = !!page && (!!pending || editing || !!failed || !!changed || expired || renewing)
    // Follow-up reads use only the displayed snapshot and its submitted HTTP inputs.
    const snapshot = page?.data.snapshotId && !retained
        ? { ...request(page.read.params.inputs), snapshotId: page.data.snapshotId } : undefined
    const error = failed?.error
    const failure = expired && !pending && !editing && (!failed || error instanceof ApiError && error.code === "api_snapshot_expired") ? {
        message: ownerSnapshot ? "快照已失效，请重新读取所属组件后打开明细。" : "快照已失效，请重新读取当前组件。",
        retryable: !ownerSnapshot,
    } : failed && pageFailure(error)
    return {
        expired, invalidate: () => invalidateSnapshot(displayedId), busy: !!pending, updatedAt: page?.updatedAt ?? 0, data: page?.data, frame: page?.frame,
        inputs: page?.read.params.inputs, editing, submit, displayed: page?.read.runtime ?? runtime, retained,
        failure: editing && failure ? { ...failure, retryable: false } : failure,
        autoRefreshKey: automatic && page ? JSON.stringify([scope.version.id, datasourceId, componentId]) : undefined,
        stale: error instanceof ApiError && error.code === "workspace_revision_conflict",
        edit(next: ApiRawValues) {
            fail(undefined)
            let same = false
            try {
                same = !!page && JSON.stringify(parseInputs(capability.inputs, next)) === JSON.stringify(page.read.params.inputs)
            } catch { /* An incomplete edit remains unapplied until form submission. */ }
            edit(!same)
        },
        cancel: () => {
            load(undefined)
            if (pending?.snapshotId && page?.data.transformRead && page.epoch !== epoch) {
                fail({ read: pending, error: new ApiError(503, "已取消更新展示凭据。", "api_display_cancelled") })
            } else if (changedInputs) edit(true)
            else if (page && changed && !runtime.chart && JSON.stringify(page.filters) === JSON.stringify(context.filters)) {
                // Revert local controls and pagination without re-reading the original page.
                onQuery(page.tableQuery ?? {})
                onPage(page.read.runtime?.offset ?? 0)
            }
        },
        unapplied: !!changed && !pending && !failed && !editing && !expired,
        refresh(trigger?: "automatic") {
            if (pending || editing) return
            if (trigger === "automatic" && (!automatic || failed || changed || expired)) return
            if (expired && page && !ownerSnapshot) {
                load(request(page.read.params.inputs))
                fail(undefined)
            } else if (failed && failure?.retryable) {
                const rebuild = error instanceof ApiError && error.code === "api_snapshot_incomplete" && !failed.read.snapshotId
                load({ ...failed.read, runtime, automatic: false, refresh: rebuild || failed.read.refresh })
                fail(undefined)
            } else if (page) load(request(page.read.params.inputs, trigger === "automatic", !ownerSnapshot && !changed,
                runtime.chart && changed ? page.data.snapshotId : undefined))
        },
        operationError: snapshot && operationError,
        tableOperation: snapshot && ((purpose: "total" | "complete") => {
            reportOperation(undefined)
            load({ ...snapshot, purpose })
        }),
        preparing: pending?.purpose === "complete",
        snapshot, draftId, rejectScope, readSnapshot: snapshot && ((signal: AbortSignal) => readPage(snapshot, signal, draftId, paged)),
        previewConfirmed: scope.kind === "version" && !!page?.read.snapshotId,
        async refreshDisplay() {
            if (snapshot) load(snapshot)
            return undefined
        },
    }
}

type ComparisonPage = {
    primary: ApiPageData
    read: ApiComponentRequest
    data?: ApiPageData
    frame?: ReturnType<typeof chartFrame>
    failure?: BlockResult["failure"]
}

// A comparison never owns an upstream request. It expires with its exact primary result,
// including when the same snapshot is regrouped or a new HTTP input is submitted.
export function useApiComparison(context: QueryContext, componentId: string, page: ReturnType<typeof useApiPage>,
    chart: WorkspaceRuntimeParams["chart"], epoch: string): BlockResult {
    const client = useQueryClient()
    const { snapshot, draftId } = page
    const primary = chart && snapshot ? page.data : undefined
    const [prior, setPrior] = useState<ComparisonPage>()
    if (prior?.primary !== primary || primary && JSON.stringify(prior?.read.runtime?.chart) !== JSON.stringify(chart)) {
        setPrior(primary && snapshot && { primary, read: { ...snapshot, runtime: { ...snapshot.runtime, chart } } })
    }
    const pending = prior && !prior.data && !prior.failure ? prior.read : undefined
    usePendingRead(pending, null, async (read, signal) => {
        if (!prior) return
        try {
            const data = await readPage(read, signal, draftId, false)
            if (signal.aborted) return
            if (data.snapshotId !== read.snapshotId || data.partial || data.truncated) {
                setPrior({ ...prior, failure: { message: "对比数据不完整，请重新读取图表。", retryable: false } })
            } else {
                setPrior({ ...prior, data, frame: chartFrame(read.runtime ?? {}, data) })
            }
        } catch (problem) {
            if (signal.aborted || page.rejectScope(problem)) return
            setPrior({ ...prior, failure: pageFailure(problem) })
        }
    })
    const data = prior?.data
    const display = useTransformDisplay(context, componentId, epoch, data?.rows, data?.transformRead, prior?.frame)
    return {
        rows: data?.rows ?? [], calendar: data?.calendar, hasMore: !!data?.hasMore,
        transforms: display?.fields, status: prior?.failure ? "error" : data ? "ready" : "loading",
        failure: prior?.failure, pending: !!pending || !!display?.pending, refreshing: false,
        refresh: () => { if (prior?.failure) setPrior({ primary: prior.primary, read: prior.read }) },
        inspection: data && prior ? {
            read: inspectionReader(client, context, componentId, prior.read.runtime ?? {}, "page", data.calendar?.anchor),
        } : undefined,
    }
}
