import type { chartFrame } from "@/components/workspace-blocks/chart/derived"
import { PreviewLeases } from "./host"
import { reportRuntime } from "@/services/api/log-center"
import { useContext, useLayoutEffect, useState, useSyncExternalStore } from "react"
import type { TransformDisplay } from "@/components/workspace-blocks/shared/types"
import type { WorkspaceQueryRow } from "@shared/schemas/workspace-results"
import type { QueryContext } from "../use-workspace-component"
import { displayTransform } from "./display"
import { foreground, runtimeVersion, watchRuntime } from "./runtime"

const idle = () => () => {}
const disabled = () => ""
export function useRuntimeGeneration(active: boolean) {
    return useSyncExternalStore(active ? watchRuntime : idle, active ? runtimeVersion : disabled)
}

type Snapshot = { read: string; epoch: string; fields: ReadonlyMap<string, TransformDisplay> }
export function useTransformDisplay(
    { document, scope }: QueryContext, componentId: string, epoch: string,
    rows?: WorkspaceQueryRow[], read?: string, frame?: ReturnType<typeof chartFrame>, previewConfirmed = false,
) {
    const [snapshot, setSnapshot] = useState<Snapshot>()
    const [permission, setPermission] = useState<string>()
    const register = useContext(PreviewLeases)
    const workspace = scope.kind === "draft" ? scope.baseline?.id : scope.version.id
    const revision = scope.kind === "draft" ? scope.baseline?.revision : scope.version.revision
    const history = scope.kind === "version"
    const component = document.components.find((item) => item.id === componentId)
    const bindings = component && "transforms" in component ? component.transforms : undefined
    const query = bindings && component && "queryId" in component ? document.queries.find((item) => item.id === component.queryId) : undefined
    const confirmed = history && !!read && (previewConfirmed || permission === read)
    const current = read && snapshot?.read === read && epoch === snapshot.epoch ? snapshot.fields : undefined
    if (snapshot && !current) setSnapshot(undefined)
    if (permission && permission !== read && read) setPermission(undefined)
    useLayoutEffect(() => {
        if (!read || !rows?.length || !query || !bindings || !component || !workspace || !foreground()) {
            return
        }
        const controller = new AbortController()
        const fields = new Map<string, TransformDisplay>()
        for (const binding of bindings) {
            const target = binding.target
            const publish = (display: TransformDisplay) => {
                if (controller.signal.aborted) return
                if (display.state === "failed" && revision && fields.get(target)?.state !== "failed") {
                    reportRuntime({ id: workspace, revision }, "script_failure", component.id)
                }
                fields.set(target, display)
                setSnapshot({ read, epoch, fields: new Map(fields) })
            }
            void displayTransform({
                workspace, component, query, rows, read, frame, binding, history, confirmed,
                register: register ? (lease) => register([lease]) : undefined,
            }, controller.signal, publish).catch(() => publish({ state: "failed" }))
        }
        return () => controller.abort()
    }, [workspace, revision, bindings, component, query, read, rows, frame, epoch, confirmed, history, register])

    function confirm(token: string) { setPermission(token) }

    if (!bindings) return
    const fields = new Map<string, TransformDisplay>()
    let pending = false
    let verified = true
    for (const { target } of bindings) {
        const display = current?.get(target) ?? { state: read && rows?.length && workspace && query ? "pending" : "paused" }
        if (display.state === "pending") pending = true
        if (display.state !== "ready") verified = false
        fields.set(target, display)
    }
    return { fields: current?.size === fields.size ? current : fields, pending, verified, confirm }
}
