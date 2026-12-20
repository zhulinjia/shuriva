import { useState, type SetStateAction } from "react"
import { useQueryClient } from "@tanstack/react-query"
import { isApiEngine, type PublicDatasource } from "@shared/schemas/datasource"
import { datasourceListQuery } from "../queries"
import { useReportDirty, useReportPending } from "../use-report-dirty"
import { AddSourceForm } from "./add-source-form"
import { SourceMetadata, type MetadataDraft } from "./source-metadata"
import { SourceDirectory } from "./source-directory"
import { ApiSourcePage } from "./api-source-page"

type Props = {
    onAskTable: (sourceId: string, table: string) => void
    onDirtyChange: (dirty: boolean) => void
    onPendingChange?: (pending: boolean) => void
}

export function SourcePage({ onDirtyChange, onPendingChange, onAskTable }: Props) {
    const client = useQueryClient()
    const [selected, setSelected] = useState<PublicDatasource | null>(null)
    const [created, setCreated] = useState<{ id: string; message: string }>()
    const [{ drafts, dirtyIds }, setDrafts] = useState(() => ({
        drafts: {} as Record<string, MetadataDraft>,
        dirtyIds: new Set<string>(),
    }))
    const [connectionDirty, setConnectionDirty] = useState(false)
    const [expanded, setExpanded] = useState(false)
    const [adding, setAdding] = useState(false)
    const [removing, setRemoving] = useState(false)
    const [saving, setSaving] = useState(false)
    const [editingApi, setEditingApi] = useState(false)
    useReportDirty(editingApi || connectionDirty || dirtyIds.size > 0, onDirtyChange)
    useReportPending(adding || saving || removing, onPendingChange)

    const updateDraft = (id: string, update: SetStateAction<MetadataDraft | null>) => {
        setDrafts(current => {
            const previous = current.drafts[id] ?? null
            const value = typeof update === "function" ? update(previous) : update
            if (previous === value) return current
            const next = { ...current.drafts }
            if (value) next[id] = value
            else delete next[id]
            // The directory only needs to know which sources have unsaved changes.
            return { drafts: next, dirtyIds: previous && value ? current.dirtyIds : new Set(Object.keys(next)) }
        })
    }
    function added(source: PublicDatasource, message: string) {
        setExpanded(false)
        setCreated({ id: source.id, message })
        void client.invalidateQueries({ queryKey: datasourceListQuery.queryKey })
    }

    return <>
        <div hidden={!!selected}>
            <SourceDirectory key={created?.id} created={created} dirtyIds={dirtyIds}
                onRemoved={id => updateDraft(id, null)} onRemoving={setRemoving}
                connectionDirty={connectionDirty} disabled={adding} onAdd={() => setExpanded(true)} onSelect={setSelected} />
        </div>
        <AddSourceForm drawer={{ open: expanded, close: () => setExpanded(false) }}
            onDirtyChange={setConnectionDirty} onPendingChange={setAdding}
            onCreated={source => added(source, "连接已添加。")}
            onImported={(source, count) => added(source, `已导入 ${count} 张表。`)} />
        {selected && (isApiEngine(selected.engine) ?
            <ApiSourcePage key={selected.id} id={selected.id} onBack={() => setSelected(null)} onPending={setSaving} onDirty={setEditingApi} />
            : <SourceMetadata key={selected.id} source={selected}
            onAskTable={table => onAskTable(selected.id, table)}
            draft={drafts[selected.id]} onDraft={value => updateDraft(selected.id, value)}
            onPendingChange={setSaving} onBack={() => setSelected(null)} />)}
    </>
}
