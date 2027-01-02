import { lazy, Suspense, useContext, useState } from "react"
import type { AssistantBlock } from "@shared/schemas/assistant-turn"
import { Button } from "@/components/ui/button"
import { SqlHost } from "./host"

type Proposal = Extract<AssistantBlock, { kind: "sql" }>
const Editor = lazy(() => import("./editor"))

export function SqlButton({ proposal }: { proposal?: Proposal }) {
    const host = useContext(SqlHost)
    const [open, setOpen] = useState(false)
    if (!host || !host.sources.size || proposal && !host.sources.has(proposal.sourceId)) return null
    const templates = !proposal && host.document
    if (templates && !templates.sqlActions?.length && !templates.queries.some(query => !query.api)) return null
    const stale = proposal?.workspace && (proposal.workspace.id !== host.workspace?.id || proposal.workspace.revision !== host.workspace?.revision)
    const disabled = host.disabled || !!stale
    const show = () => { if (!disabled) setOpen(true) }
    return <>
        <Button type="button" variant={proposal ? "outline" : "ghost"} size="sm" className={templates ? "self-start" : undefined}
            disabled={disabled} onClick={show}>
            {stale ? "工作台已更新，请重新提议" : proposal ? "核对 SQL 提案" : templates ? "已保存的 SQL" : "SQL"}
        </Button>
        {open && <Suspense fallback={<span role="status">打开中…</span>}><Editor key={host.workspace?.revision} host={host} proposal={proposal} close={() => setOpen(false)} /></Suspense>}
    </>
}
