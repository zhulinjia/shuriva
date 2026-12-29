import type { TransformBinding } from "@shared/schemas/browser-transform"
import type { WorkspaceQuery } from "@shared/schemas/workspace"
import type { WorkspaceQueryRow } from "@shared/schemas/workspace-results"
import { ApiError } from "@/services/api/http"
import { authorizeRun, renewTransforms } from "@/services/api/transforms"
import type { TransformDisplay } from "@/components/workspace-blocks/shared/types"
import type { chartFrame } from "@/components/workspace-blocks/chart/derived"
import { projectTransform, type ScriptComponent } from "./project"
import { foreground, privateKey, runtimeVersion, transformScheduler } from "./runtime"

type Batch = {
    workspace: string
    component: ScriptComponent
    query: WorkspaceQuery
    binding: TransformBinding
    read: string
    rows: WorkspaceQueryRow[]
    frame?: ReturnType<typeof chartFrame>
    confirmed: boolean
    history: boolean
    register?: (lease: string) => () => void
}

// Associate a successful projection with its lease. Renewal never re-executes
// the script, never transfers rows and cannot extend the deadline on failure.
export async function displayTransform(batch: Batch, signal: AbortSignal, publish: (result: TransformDisplay) => void) {
    const { workspace, component, query, binding, rows, read, confirmed, history } = batch
    const { digest, target, scope, output } = binding
    const key = privateKey(workspace, component.id, digest)
    const scheduler = transformScheduler()
    const generation = runtimeVersion()
    const active = () => foreground() && !signal.aborted && generation === runtimeVersion()
    const send = (value: TransformDisplay) => { if (active()) publish(value) }
    if (history && !confirmed) return send({ state: "confirmation" })
    const result = await scheduler.schedule(JSON.stringify([key, read]), signal, async (current, execute) => {
        const notify = (state: "paused" | "failed" | "confirmation") => {
            if (!current.aborted) send({ state })
        }
        if ((!confirmed && await scheduler.isBlocked(key)) || !active() || current.aborted) return notify("paused")
        const started = performance.now()
        let authorization
        try {
            authorization = await authorizeRun({
                read, componentId: component.id, target, digest, ...(confirmed && { confirmed: true as const }),
            }, current)
        } catch (error) {
            const code = error instanceof ApiError ? error.code : undefined
            return notify(code === "workspace_transform_confirmation" ? "confirmation"
                : code === "workspace_transform_paused" ? "paused" : "failed")
        }
        const deadline = started + authorization.ttlMs
        if (!active() || current.aborted || performance.now() >= deadline || (!confirmed && scheduler.paused(key))) return notify("paused")
        const { lease, source, fields } = authorization
        const projected = projectTransform(component, query, binding, fields, rows, batch.frame)
        if (!projected) return notify("failed")
        if (history && !projected.inputs.length) return notify("paused")
        const reply = projected.inputs.length ? await execute({
            checkOnly: false, scope, output, inputs: projected.inputs, source,
            ...(authorization.dictionary && { lookup: { field: target, entries: authorization.dictionary } }),
        }, {
            key, batch: read, explicit: confirmed,
            signal: AbortSignal.timeout(Math.max(0, Math.floor(deadline - performance.now()))),
        }) : { ok: true as const, values: [] }
        if (!reply.ok) return notify(reply.code === "cancelled" ? "paused" : "failed")
        return { lease, deadline, values: projected.restore(reply.values), derived: projected.labels(reply.values) }
    })
    if (!result) return
    const { lease, values, derived } = result
    let deadline = result.deadline
    if (!active() || performance.now() >= deadline || (!confirmed && scheduler.paused(key))) return send({ state: "paused" })
    let release: (() => void) | undefined
    let expiry: number
    let timer: number
    let expired = false
    function expire() {
        expired = true
        release?.()
        clearTimeout(timer)
        clearTimeout(expiry)
        send({ state: "paused" })
    }
    async function renew() {
        const start = performance.now()
        if (!active() || expired || start >= deadline || (!history && scheduler.paused(key))) return expire()
        try {
            const grant = await renewTransforms([lease], signal)
            if (!active() || expired || performance.now() >= deadline) return expire()
            clearTimeout(expiry)
            deadline = start + grant.ttlMs
            schedule()
        } catch {
            expire()
        }
    }
    function schedule() {
        const left = deadline - performance.now()
        if (left <= 0) return expire()
        send({ state: "ready", values, ...(derived && { derived }), deadline })
        timer = window.setTimeout(() => { void renew() }, left * 0.7)
        expiry = window.setTimeout(expire, left)
    }
    if (values.length) release = batch.register?.(lease)
    signal.addEventListener("abort", () => { release?.(); clearTimeout(expiry); clearTimeout(timer) }, { once: true })
    schedule()
}
