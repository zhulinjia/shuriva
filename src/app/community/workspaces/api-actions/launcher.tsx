import { lazy, Suspense, useState } from "react"
import { isApiEngine, type PublicDatasource } from "@shared/schemas/datasource"
import type { WorkspaceDocument } from "@shared/schemas/workspace"
import { Button } from "@/components/ui/button"

const Manager = lazy(() => import("./manager"))

export type ActionEditor = {
    sources: readonly PublicDatasource[]
    document?: WorkspaceDocument
    workspaceId?: string
    disabled: boolean
    apply: (document: WorkspaceDocument) => void
}

export function ApiActionLauncher({ repair, onClose, ...props }: ActionEditor & { repair?: boolean; onClose?: () => void }) {
    const [open, setOpen] = useState(false)
    const sources = props.sources.filter(source => isApiEngine(source.engine))
    if (!sources.length && !props.document?.apiActions?.length) return null
    return <>
        <Button type="button" variant="ghost" size="sm" disabled={props.disabled}
            onClick={() => setOpen(true)}>{props.document ? "管理接口操作" : "接口操作"}</Button>
        {(open || repair) && <Suspense fallback={<span role="status">正在打开…</span>}>
            <Manager {...props} sources={sources} close={() => { setOpen(false); onClose?.() }} />
        </Suspense>}
    </>
}
