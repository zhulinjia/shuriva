import { queryOperation } from "@shared/schemas/workspace-query"
import { useEffect, useEffectEvent, useRef, useState } from "react"
import { useQueryClient } from "@tanstack/react-query"
import { onWorkspaceResultsReset } from "../../queries"
import { databaseApi } from "@/services/api/database"
import { apiErrorMessage } from "@/services/api/http"
import { createClientId } from "@/lib/client-id"
import type { DatabasePreview, DatabaseStatus } from "@shared/schemas/database"
import { querySchema, type WorkspaceQuery } from "@shared/schemas/workspace"
import type { WorkspaceQueryRow } from "@shared/schemas/workspace-results"
import type { Host } from "./host"
import type { Review } from "./insert-review"

type Description = Awaited<ReturnType<typeof databaseApi.inspect>>
type Preview = { query: WorkspaceQuery; rows: WorkspaceQueryRow[] }

function usePreviewGeneration(datasourceId: string, clear: () => void) {
    const client = useQueryClient()
    const session = useRef({ generation: 0 })
    const invalidate = useEffectEvent((id: string) => {
        if (id !== datasourceId) return
        session.current.generation++
        clear()
    })
    useEffect(() => {
        const scope = session.current
        const unsubscribe = onWorkspaceResultsReset((owner, id) => { if (owner === client) invalidate(id) })
        return () => { scope.generation++; unsubscribe() }
    }, [client])
    return session
}

function usePendingWrite(close: () => void) {
    const [review, setReview] = useState<Review>()
    const [notice, setNotice] = useState("")
    const [approval, setApproval] = useState<DatabasePreview>()
    const [state, setState] = useState<DatabaseStatus["state"]>()
    const [busy, setBusy] = useState(false)
    async function dismiss(exit = true) {
        if (busy) return
        if (approval && (!state || state === "pending")) {
            setBusy(true)
            try {
                const status = await databaseApi.cancel(approval).catch(() => databaseApi.status(approval.executionId))
                if (status.state !== "cancelled") {
                    setState(status.state)
                    return
                }
            } catch {
                setState("unknown")
                return
            } finally { setBusy(false) }
        }
        if (exit) close()
        else { setState(undefined); setApproval(undefined) }
    }

    function closeReview(message?: string) {
        setReview(undefined)
        setNotice(message ?? "")
    }

    return { approval, setApproval, state, setState, busy, setBusy, dismiss, review, setReview, notice, setNotice, closeReview }
}

export function useSqlPreview(host: Host, { datasourceId, sql, parameters }: Pick<WorkspaceQuery, "datasourceId" | "parameters"> & { sql: string },
    prior: WorkspaceQuery | false | undefined, close: () => void) {
    const [summary, setSummary] = useState<Description>()
    const [preview, setPreview] = useState<Preview>()
    const [permissions, setPermissions] = useState(false)
    const [error, setError] = useState("")
    const { approval, setApproval, state, setState, busy, setBusy, dismiss,
        review, setReview, notice, setNotice, closeReview } = usePendingWrite(close)
    const session = usePreviewGeneration(datasourceId, () => {
        setNotice("")
        setReview(undefined)
        setPreview(undefined)
        setPermissions(false)
        // Keep the outcome of a dispatched operation available even when it invalidates its own table.
        if (approval && state) return
        setSummary(undefined)
        setError("数据源已变化，请重新检查或预览。")
        if (approval) {
            setApproval(undefined)
            void databaseApi.cancel(approval).catch(() => {})
        }
    })
    const available = !!sql.trim() && host.sources.has(datasourceId) && !busy && !host.disabled
    const input = { datasourceId, sql, workspace: host.workspace }

    function clear() {
        setSummary(undefined)
        setError("")
        setPreview(undefined)
        setPermissions(false)
        setNotice("")
    }

    async function run(mode: "inspect" | "preview" | "permissions") {
        if (!available || review) return
        setNotice("")
        setBusy(true)
        setError("")
        setPreview(undefined)
        try {
            const request = session.current.generation
            const result = await databaseApi.inspect({ ...input, parameters })
            if (request !== session.current.generation) return
            setSummary(result)
            if (mode === "inspect") return
            if (result.kind === "mutation") {
                if (mode === "permissions") { setPermissions(true); return }
                const ticket = await databaseApi.prepare(input)
                if ("review" in ticket) {
                    if (request === session.current.generation) setReview(ticket)
                    return
                }
                if (request !== session.current.generation) {
                    await databaseApi.cancel(ticket).catch(() => {})
                    return
                }
                setApproval(ticket)
                return
            }
            const query = querySchema.parse({
                id: prior ? prior.id : createClientId(), operation: queryOperation, sql, parameters, identity: result.identity, annotations: result.annotations, datasourceId, limit: prior ? prior.limit : undefined,
                ...(prior && sql === prior.sql && { inputs: prior.inputs, timeAxis: prior.timeAxis }),
                table: result.table, fields: result.fields.map(f => f.name),
            })
            const data = await databaseApi.read(query)
            if (request === session.current.generation) setPreview({ rows: data.rows, query })
        } catch (e) { setError(apiErrorMessage(e, "请核对语句和字段。")) } finally { setBusy(false) }
    }

    function closePermissions() {
        setPermissions(false)
        setError("")
    }

    return {
        notice, busy, setBusy, approval, state, setState, dismiss, review, closeReview,
        summary, preview, permissions, closePermissions, error, setError, available, clear, run,
    }
}
