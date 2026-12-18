import { useState } from "react"
import { useQuery } from "@tanstack/react-query"
import { ArrowLeft } from "lucide-react"
import { Button } from "@/components/ui/button"
import { getApiSettings } from "@/services/api/api-sources"
import { apiErrorMessage } from "@/services/api/http"
import { ApiSourceEditor } from "./api-source-editor"
import { useReportDirty, useReportPending } from "../use-report-dirty"

type Props = {
    id: string
    onBack: () => void
    onPending: (value: boolean) => void
    onDirty: (value: boolean) => void
}

export function ApiSourcePage({ id, onBack, onPending, onDirty }: Props) {
    const [busy, setBusy] = useState(false)
    const [dirty, setDirty] = useState(false)
    const [leaving, setLeaving] = useState(false)
    useReportDirty(dirty, onDirty)
    useReportPending(busy, onPending)
    const settings = useQuery({
        queryKey: ["api-settings", id], queryFn: ({ signal }) => getApiSettings(id, signal),
        gcTime: 0, staleTime: Infinity, retry: false,
    })
    return <section className="mx-auto flex h-dvh max-w-3xl flex-col p-3 sm:p-6">
        <header className="mb-4 flex items-center gap-3">
            <Button variant="ghost" size="icon-sm" aria-label="返回数据源" onClick={() => dirty ? setLeaving(true) : onBack()} disabled={busy}><ArrowLeft /></Button>
            <h1 className="truncate text-lg font-semibold">{settings.data?.source.name ?? "服务连接"}</h1>
        </header>
        {leaving && dirty && <div className="mb-2 flex flex-wrap items-center gap-2 text-sm" role="status">
            <span>返回后未保存的接口修改会丢失。</span>
            <Button size="sm" variant="outline" onClick={() => setLeaving(false)}>继续编辑</Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={onBack}>放弃并返回</Button>
        </div>}
        {settings.isPending ? <p role="status">正在读取接口…</p> : settings.isError ?
            <p role="alert">{apiErrorMessage(settings.error, "无法读取接口。")}
                <Button variant="outline" onClick={() => void settings.refetch()}>重试</Button>
            </p> : <div className="grid min-h-0 overflow-hidden rounded-lg border bg-card">
                <ApiSourceEditor engine={settings.data.source.engine} saved={settings.data} id={id} onSaved={onBack}
                    onPending={setBusy} onDirty={setDirty} />
            </div>}
    </section>
}
