import { containingSubview } from "@shared/workspace-subviews"
import { useContext, useLayoutEffect, useRef, useState } from "react"
import { CodeXml } from "lucide-react"
import { Button } from "@/components/ui/button"
import type { WorkspaceRuntimeParams } from "@shared/schemas/workspace"
import type { QueryContext } from "../use-workspace-component"
import TransformEditor from "./editor"
import { targetFields, type TrialTarget } from "./trial"
import { TransformHost } from "./host"
import type { useTransformDisplay } from "./use-display"

export type TransformControlProps = {
    readSnapshot?: TrialTarget["readSnapshot"]
    context: QueryContext
    componentId: string
    params: WorkspaceRuntimeParams
    ready: boolean
    display: ReturnType<typeof useTransformDisplay>
    refresh: () => Promise<string | undefined>
    updatedAt: number
}

export function TransformControl({ context, componentId, params, ready, display, refresh, updatedAt, readSnapshot, field, clearField }:
    TransformControlProps & { field?: string; clearField: () => void }) {
    const host = useContext(TransformHost)
    const [open, setOpen] = useState(false)
    const trigger = useRef<HTMLButtonElement>(null)
    const { document, scope } = context
    const component = document.components.find((item) => item.id === componentId)
    const register = host?.register
    useLayoutEffect(() => {
        if (ready && component && component.type !== "placeholder" && scope.kind !== "version")
            return register?.({ context, params, component, updatedAt, readSnapshot })
    }, [register, context, params, component, updatedAt, ready, scope.kind, readSnapshot])
    if (!component || component.type === "placeholder" || containingSubview(document, component)) return
    if (scope.kind === "version") {
        if (!display || display.verified) return
        return <Button type="button" size="sm" variant="outline" disabled={!ready || display.pending}
            aria-label={"预览脚本 · " + component.title}
            title={component.transforms?.map((b) => b.target + " · " + ({ value: "单个值", row: "同一行", page: "当前结果" })[b.scope]).join("，")}
            onClick={async () => {
                const next = await refresh()
                if (next) display.confirm(next)
            }}>预览脚本</Button>
    }
    if (!host || (!host.enabled && !display) || !targetFields({ context, component }).length) return
    const proposal = host.candidate?.componentId === componentId
    const name = "显示脚本 · " + component.title
    const blocked = display && !display.pending && !display.verified
    const failures = component.transforms?.filter((binding) => display?.fields.get(binding.target)?.state === "failed").map((binding) => binding.target)
    return <>
        <Button ref={trigger} type="button" size="icon-sm" variant="ghost" aria-label={name} aria-haspopup="dialog"
            className={blocked ? "text-destructive" : display ? "text-primary" : "text-muted-foreground"}
            title={failures?.length ? failures.join("、") + " 处理失败，请检查脚本或通过 AI 工作台助手调整。"
                : blocked ? "脚本未运行，点此检查或重新启用" : display ? name : "通过 AI 工作台助手生成显示脚本"}
            disabled={!display && host.locked} onClick={() => setOpen(true)}>
            <CodeXml aria-hidden="true" />
        </Button>
        {(open || field || proposal) && <TransformEditor initialField={field}
            finalFocus={open ? trigger : undefined}
            readSnapshot={readSnapshot} updatedAt={updatedAt} context={context} params={params} component={component} ready={ready}
            refresh={() => { void refresh() }} close={(applied) => { setOpen(false); clearField(); if (proposal) host.dismiss?.(applied) }} />}
    </>
}
