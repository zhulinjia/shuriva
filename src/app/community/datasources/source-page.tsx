import { useReportDirty, useReportPending } from "../use-report-dirty"
import type { PublicDatasource } from "@shared/schemas/datasource"
import { datasourceListQuery } from "../queries"
import { useState, type SetStateAction } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { Plus } from "lucide-react"
import { Button } from "@/components/ui/button"
import { AddSourceForm } from "./add-source-form"
import type { DatasourcePreferences } from "@shared/schemas/datasource-metadata"
import { engineName } from "./source-display"
import { SourceMetadata } from "./source-metadata"
import { MobileNavigation } from "../layout/community-sidebar"

type Props = {
    onAskTable: (sourceId: string, table: string) => void
    onDirtyChange: (dirty: boolean) => void
    onPendingChange?: (pending: boolean) => void
}

export function SourcePage({ onDirtyChange, onPendingChange, onAskTable }: Props) {
    const client = useQueryClient()
    const sources = useQuery(datasourceListQuery)
    const [selectedSource, setSelectedSource] = useState<PublicDatasource | null>(null)
    const [importMessage, setImportMessage] = useState("")
    const [drafts, setDrafts] = useState<Record<string, DatasourcePreferences>>({})
    const [connectionDirty, setConnectionDirty] = useState(false)
    const [expanded, setExpanded] = useState(false)
    const [adding, setAdding] = useState(false)
    const [saving, setSaving] = useState(false)
    const dirty = connectionDirty || Object.keys(drafts).length > 0
    useReportDirty(dirty, onDirtyChange)
    useReportPending(adding || saving, onPendingChange)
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
    // Keep the form mounted so its connection and file selection stay local to this visit.
    const empty = sources.isSuccess && sources.data.length === 0
    const formVisible = expanded || empty
    const list = (
        <div hidden={!!selectedSource} className="mx-auto max-w-5xl p-4 md:p-6">
            <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2">
                    <MobileNavigation />
                    <h1 className="text-2xl font-semibold">数据源</h1>
                </div>
                {!empty && !sources.isPending && (
                    <Button
                        aria-controls="source-connection"
                        aria-expanded={formVisible}
                        variant={formVisible ? "outline" : "default"}
                        disabled={adding}
                        onClick={() => {
                            setExpanded(!formVisible)
                            setImportMessage("")
                        }}
                    >
                        {!formVisible && <Plus aria-hidden="true" />}
                        {formVisible ? "收起表单" : connectionDirty ? "继续添加数据源" : "添加数据源"}
                    </Button>
                )}
            </div>
            <p className="mt-2 text-sm text-muted-foreground">连接数据库或导入 CSV、Excel，供工作台只读查询。</p>
            {!selectedSource && importMessage && <p role="status" className="mt-3 text-sm">{importMessage}</p>}
            <div className="mt-5 space-y-5">
                <div id="source-connection" hidden={!formVisible} className="max-w-2xl">
                    <AddSourceForm
                        onDirtyChange={setConnectionDirty}
                        onPendingChange={setAdding}
                        onCreated={() => {
                            setExpanded(false)
                            setImportMessage("连接已添加。")
                            void client.invalidateQueries({ queryKey: datasourceListQuery.queryKey })
                        }}
                        onImported={(source, count, hasConnectionDraft) => {
                            void client.invalidateQueries({ queryKey: datasourceListQuery.queryKey })
                            setImportMessage(`已导入 ${count} 张表。`)
                            setExpanded(hasConnectionDraft)
                            if (!hasConnectionDraft) setSelectedSource(source)
                        }}
                    />
                </div>
                <section hidden={empty}>
                    <h2 className="mb-3 font-medium">已连接的数据源</h2>
                    {sources.isPending ? (
                        <p className="text-sm text-muted-foreground">正在读取…</p>
                    ) : sources.isError ? (
                        <p role="alert" className="text-sm text-destructive">
                            读取失败，请重试。
                            <Button variant="outline" size="sm" onClick={() => void sources.refetch()}>重试</Button>
                        </p>
                    ) : (
                        <ul className="divide-y rounded-lg border bg-card">
                            {sources.data.map((source) => (
                                <li className="flex items-center justify-between gap-3 p-4" key={source.id}>
                                    <span className="min-w-0">
                                        <span className="block truncate text-sm font-medium">{source.name}</span>
                                        <span className="text-xs text-muted-foreground">
                                            {engineName[source.engine]} · 只读{drafts[source.id] ? " · 有未保存的说明" : ""}
                                        </span>
                                    </span>
                                    <Button type="button" variant="outline" size="sm" disabled={adding} onClick={() => {
                                        setImportMessage("")
                                        setSelectedSource(source)
                                    }}>
                                        查看结构
                                    </Button>
                                </li>
                            ))}
                        </ul>
                    )}
                </section>
            </div>
        </div>
    )
    return (
        <>
            {list}
            {selectedSource && (
                <SourceMetadata
                    source={selectedSource}
                    onAskTable={(table) => onAskTable(selectedSource.id, table)}
                    importMessage={importMessage}
                    draft={drafts[selectedSource.id]}
                    onDraft={(value) => updateDraft(selectedSource.id, value)}
                    onPendingChange={setSaving}
                    onBack={() => {
                        setSelectedSource(null)
                        setImportMessage("")
                    }}
                />
            )}
        </>
    )
}
