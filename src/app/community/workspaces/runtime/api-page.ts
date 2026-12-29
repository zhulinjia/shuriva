import { useEffect, useLayoutEffect, useState } from "react"
import { useQueryClient } from "@tanstack/react-query"
import type { ApiCapability, ApiReadParams } from "@shared/schemas/api-source"
import type { ApiComponentRequest, ApiPageResult } from "@shared/schemas/api-workspace"
import { readApiComponent } from "@/services/api/api-workspace"
import { ApiError } from "@/services/api/http"
import { clearWorkspaceSelections, onWorkspaceResultsReset, workspaceListQuery } from "../../queries"
import { getQueryFailure, invalidatesSource, type QueryContext } from "./use-workspace-component"

type Read = {
    request: ApiComponentRequest
    index: number
    cursors: string[]
}

function apiScope({ scope, document }: QueryContext): ApiComponentRequest["scope"] {
    if (scope.kind === "draft") return { kind: "draft", baseline: scope.baseline, document }
    return scope.kind === "version" ? { kind: "version", ...scope.version } : { kind: "saved", ...scope.version }
}

// Inputs, opaque cursors and results belong to a single mounted component. No URL, shared cache or persistent storage.
export function useApiPage(context: QueryContext, componentId: string, capability: ApiCapability, maxSize: number, filled: boolean) {
    const client = useQueryClient()
    const { scope, datasourceId } = context
    const draftId = scope.kind === "draft" && !scope.baseline ? scope.draftId : undefined
    const target = apiScope(context)
    function first(params: ApiReadParams, automatic = false): Read {
        return { request: { scope: target, params, componentId, automatic }, index: 1, cursors: [] }
    }
    const [pending, load] = useState<Read | undefined>(() =>
        !filled && scope.kind === "saved" && capability.automatic && !capability.inputs.some(input => input.required)
            ? first({ inputs: {}, size: maxSize }, true) : undefined)
    const [page, display] = useState<{ read: Read; data: ApiPageResult; updatedAt: number }>()
    const [error, fail] = useState<unknown>()
    const [editing, edit] = useState(false)

    useLayoutEffect(() => onWorkspaceResultsReset((owner, id) => {
        if (client !== owner || id && id !== datasourceId) return
        load(undefined)
        display(undefined)
    }), [client, datasourceId])

    useEffect(() => {
        if (!pending) return
        const controller = new AbortController()
        const { signal } = controller
        // Defer the first dispatch so an immediately discarded render cannot issue an external request.
        const timer = window.setTimeout(async () => {
            try {
                const data = await readApiComponent(pending.request, signal, draftId)
                if (!signal.aborted) display({ read: pending, data, updatedAt: performance.now() })
            } catch (problem) {
                if (signal.aborted) return
                if (problem instanceof ApiError) {
                    if (problem.code === "workspace_revision_conflict") {
                        void client.invalidateQueries({ queryKey: workspaceListQuery.queryKey })
                    }
                    if (invalidatesSource(problem)) clearWorkspaceSelections(client, datasourceId, "source")
                    else if ([401, 404, 409].includes(problem.status)) clearWorkspaceSelections(client, datasourceId)
                }
                display(undefined)
                fail(problem)
            } finally {
                if (!signal.aborted) load(undefined)
            }
        }, 0)
        return () => { window.clearTimeout(timer); controller.abort() }
    }, [pending, client, datasourceId, draftId])

    const data = page?.data
    const current = page?.read
    const index = current?.index ?? 1
    const params = current?.request.params
    const size = params?.size ?? maxSize
    const sort = params?.sort
    const cursor = capability.pagination === "cursor"
    const next = !!data && !data.truncated && (cursor ? !!data.cursor : index < 100000 && data.more !== false && data.rows.length > 0)
    function apply(read: Read) {
        if (pending) return
        fail(undefined)
        edit(false)
        load(read)
    }
    function move(forward: boolean) {
        if (!current || !params || editing || (forward ? !next : index <= 1)) return
        const targetPage = index + (forward ? 1 : -1)
        const cursors = !cursor ? [] : forward ? [...current.cursors, data!.cursor!] : current.cursors.slice(0, -1)
        const position = cursor ? { cursor: cursors.at(-1) } : { page: targetPage }
        apply({ ...first({ ...params, ...position }), index: targetPage, cursors })
    }
    return {
        busy: !!pending, updatedAt: page?.updatedAt ?? 0, data, sort, size, index, move, next, editing,
        failure: error ? error instanceof ApiError && error.status === 400
            ? { message: error.message, retryable: false } : { ...getQueryFailure(error), retryable: false } : undefined,
        stale: error instanceof ApiError && error.code === "workspace_revision_conflict",
        edit: () => edit(true),
        submit: (inputs: ApiReadParams["inputs"]) => apply(first({ inputs, size, sort })),
        restart: (change: Pick<ApiReadParams, "size" | "sort">) => {
            if (params && !editing) apply(first({ inputs: params.inputs, size, sort, ...change }))
        },
    }
}
export type ApiPage = ReturnType<typeof useApiPage>
