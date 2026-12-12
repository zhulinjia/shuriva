import { useReportDirty } from "../use-report-dirty"
import type { PublicDatasource } from "@shared/schemas/datasource"
import { datasourceListQuery } from "../queries"
import { useState, type SetStateAction } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { Button } from "@/components/ui/button"
import { DatabaseConnectionForm } from "./database-connection-form"
import type { DatasourcePreferences } from "@shared/schemas/datasource-metadata"
import { FileImportDialog } from "./file-import-dialog"
import { engineName } from "./source-display"
import { SourceMetadata } from "./source-metadata"

export function SourcePage({ onDirtyChange }: { onDirtyChange: (dirty: boolean) => void }) {
    const client = useQueryClient()
    const sources = useQuery(datasourceListQuery)
    const [selectedSource, setSelectedSource] = useState<PublicDatasource | null>(null)
    const [importOpen, setImportOpen] = useState(false)
    const [importMessage, setImportMessage] = useState("")
    const [drafts, setDrafts] = useState<Record<string, DatasourcePreferences>>({})
    const [connectionDirty, setConnectionDirty] = useState(false)
    const dirty = connectionDirty || importOpen || Object.keys(drafts).length > 0
    useReportDirty(dirty, onDirtyChange)
    const updateDraft = (id: string, update: SetStateAction<DatasourcePreferences | null>) => {
        setDrafts((current) => {
            const previous = current[id] ?? null
            const value = typeof update === "function" ? update(previous) : update
            if (previous === value) return current
            const next = { ...current }
            if (value) next[id] = value
            else delete next[id]
            return next
        })
    }
    if (selectedSource)
        return (
            <SourceMetadata
                source={selectedSource}
                importMessage={importMessage}
                draft={drafts[selectedSource.id]}
                onDraft={(value) => updateDraft(selectedSource.id, value)}
                onBack={() => {
                    setSelectedSource(null)
                    setImportMessage("")
                }}
            />
        )
    return (
        <div className="mx-auto max-w-5xl p-6 md:p-10">
            <div className="flex flex-wrap items-start justify-between gap-4">
                <div>
                    <h1 className="text-2xl font-semibold">数据源</h1>
                    <p className="mt-2 text-sm text-muted-foreground">连接数据库或导入 CSV、Excel，供工作台只读查询。</p>
                </div>
                <Button onClick={() => setImportOpen(true)}>导入本地文件</Button>
            </div>
            {importOpen && (
                <FileImportDialog onClose={() => setImportOpen(false)} onImported={(source, count) => {
                    void client.invalidateQueries({ queryKey: datasourceListQuery.queryKey })
                    setImportOpen(false)
                    setImportMessage(`已导入 ${count} 张表。`)
                    if (!connectionDirty) setSelectedSource(source)
                }} />
            )}
            {importMessage && <p role="status" className="mt-3 text-sm">{importMessage}</p>}
            <div className="mt-7 grid gap-8 lg:grid-cols-[minmax(0,1fr)_minmax(300px,420px)]">
                <section>
                    <h2 className="mb-3 font-medium">已连接的数据源</h2>
                    {sources.isPending ? (
                        <p className="text-sm text-muted-foreground">正在读取…</p>
                    ) : sources.isError ? (
                        <p role="alert" className="text-sm text-destructive">
                            读取失败，请重试。
                            <Button variant="outline" size="sm" onClick={() => void sources.refetch()}>重试</Button>
                        </p>
                    ) : sources.data.length === 0 ? (
                        <p className="rounded-lg border border-dashed p-5 text-sm text-muted-foreground">
                            还没有数据源。添加连接后即可生成工作台。
                        </p>
                    ) : (
                        <ul className="divide-y rounded-lg border">
                            {sources.data.map((source) => (
                                <li className="flex items-center justify-between gap-3 p-4" key={source.id}>
                                    <span className="min-w-0">
                                        <span className="block truncate text-sm font-medium">{source.name}</span>
                                        <span className="text-xs text-muted-foreground">
                                            {engineName[source.engine]} · 只读{drafts[source.id] ? " · 有未保存的说明" : ""}
                                        </span>
                                    </span>
                                    <Button type="button" variant="outline" size="sm" onClick={() => {
                                        if (!connectionDirty || window.confirm("当前连接尚未保存，确定离开吗？")) {
                                            setImportMessage("")
                                            setSelectedSource(source)
                                        }
                                    }}>
                                        查看结构
                                    </Button>
                                </li>
                            ))}
                        </ul>
                    )}
                </section>
                <DatabaseConnectionForm onDirtyChange={setConnectionDirty} onCreated={() => { void client.invalidateQueries({ queryKey: datasourceListQuery.queryKey }) }} />
            </div>
        </div>
    )
}
