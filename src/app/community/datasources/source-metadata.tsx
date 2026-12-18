import { MobileNavigation } from "../layout/community-sidebar"
import type { PublicDatasource } from "@shared/schemas/datasource"
import { schemaQueryKey, refreshSourceContent, updateSourcePreferencesCache } from "../queries"
import { useState, type SetStateAction } from "react"
import { replaceEqualDeep, useIsMutating, useMutation, useQuery, useQueryClient, type UseMutationResult } from "@tanstack/react-query"
import { ArrowLeft, ChevronRight, RefreshCw } from "lucide-react"
import { Button } from "@/components/ui/button"
import { ApiError } from "@/services/api/http"
import { getDatasourceSchema, saveDatasourceMetadata } from "@/services/api/datasources"
import { useReportPending } from "../use-report-dirty"
import type { DatasourcePreferences } from "@shared/schemas/datasource-metadata"
import { FileImportDialog } from "./file-import-dialog"
import { removeDraftShells } from "./field-permission-model"
import { hasAccessPolicy } from "@shared/schemas/source-access"
import { DescriptionStatus } from "./source-descriptions"
import { useSourceDescriptions } from "./use-source-descriptions"
import { SourceDefaults } from "./source-defaults"
import { SourceImpactButton } from "./source-impact"
import { SourceMetadataScope, type ScopeMemory } from "./source-metadata-scope"
import type { TableInputs } from "./source-table"
import { engineName } from "./source-display"
import { MetadataEditor } from "./source-metadata-editor"

export type MetadataDraft = { preferences: DatasourcePreferences; fileRevision?: number }

type Props = {
    source: PublicDatasource
    importMessage?: string
    draft?: MetadataDraft
    onDraft: (draft: SetStateAction<MetadataDraft | null>) => void
    onPendingChange: (pending: boolean) => void
    onBack: () => void
    onAskTable: (table: string) => void
}

function nonemptyNotes(tables: DatasourcePreferences["tables"]) {
    return tables
        .map((table) => ({ ...table, columns: table.columns.filter((column) => column.description) }))
        .filter((table) => table.description || table.columns.length)
}

function sameScope(original: DatasourcePreferences["aiScope"], next: DatasourcePreferences["aiScope"]) {
    if (original === next) return true
    const disabled = new Set(original.excludedTables)
    if (disabled.size !== (next.excludedTables?.length ?? 0) || next.excludedTables?.some(name => !disabled.has(name))) return false
    if (original.mode !== next.mode || !sameSelection(original.excluded ?? [], next.excluded ?? [])) return false
    if (original.mode === "all") return true
    return sameSelection(original.tables, next.tables)
}

type Selection = DatasourcePreferences["aiScope"]["tables"]
function sameSelection(original: Selection, next: Selection) {
    if (original.length !== next.length) return false
    const selection = new Map(original.map(({ name, columns }) => [name, new Set(columns)]))
    return next.every(({ name, columns }) => {
        const previous = selection.get(name)
        return previous?.size === columns.length && columns.every((column) => previous.has(column))
    })
}

function matchesSavedPreferences(original: DatasourcePreferences, next: DatasourcePreferences) {
    if (original.revision !== next.revision || replaceEqualDeep(original.relations, next.relations) !== original.relations) return false
    if (original.tables !== next.tables) {
        const notes = nonemptyNotes(original.tables)
        if (replaceEqualDeep(notes, nonemptyNotes(next.tables)) !== notes) return false
    }
    return sameScope(original.aiScope, next.aiScope) && replaceEqualDeep(original.access, next.access) === original.access &&
        replaceEqualDeep(original.semantics, next.semantics) === original.semantics
}

function useMetadataDraft({ source, draft, onDraft, onPendingChange }: Props, updatingSource: boolean) {
    const client = useQueryClient()
    const queryKey = schemaQueryKey(source.id)
    const schema = useQuery({ queryKey, queryFn: ({ signal }) => getDatasourceSchema(source.id, signal) })
    const [reloading, setReloading] = useState(false)
    // Only committed suggestions/relationships belong in preferences. Keep incomplete inputs local to this source.
    const [forms, setForms] = useState(() => new Map<string, TableInputs>())
    const save = useMutation({
        mutationFn: (value: MetadataDraft) => saveDatasourceMetadata(source.id, value.preferences, value.fileRevision),
        onSuccess: (preferences) => {
            updateSourcePreferencesCache(client, source, preferences)
            onDraft(null)
        },
    })
    const repairing = useIsMutating({ mutationKey: ["source-repair", source.id] }) > 0
    const pending = save.isPending || updatingSource || repairing
    useReportPending(pending, onPendingChange)
    const current = schema.data
    const preferences = draft?.preferences ?? current?.preferences
    const original = current?.preferences
    const { reset, isIdle } = save
    const change = (update: (previous: DatasourcePreferences) => DatasourcePreferences) => {
        if (!original) return
        if (!isIdle) reset()
        onDraft((previous) => {
            const updated = update(previous?.preferences ?? original)
            const next = { ...updated, access: removeDraftShells(original.access, updated.access) }
            // A refetch may show an identically shaped replacement. Never rebase local changes on it.
            const fileRevision = previous?.fileRevision ?? current?.fileRevision
            return matchesSavedPreferences(original, next) ? null : { preferences: next, fileRevision }
        })
    }
    function updateForm(key: string, input: TableInputs) {
        setForms(previous => {
            const next = new Map(previous)
            if (input.rule || input.relation) next.set(key, input)
            else next.delete(key)
            return next
        })
    }
    async function reloadAfterConflict() {
        if (reloading || pending) return
        setReloading(true)
        try {
            const result = await schema.refetch()
            if (result.isSuccess) {
                onDraft(null)
                setForms(new Map())
                save.reset()
            }
        } finally {
            setReloading(false)
        }
    }

    return { schema, current, preferences, pending, save, reloading, reloadAfterConflict, forms, updateForm, change }
}

function MetadataHeader({ source, onBack, openImport, state, filling }: Pick<Props, "source" | "onBack"> & {
    openImport: () => void
    state: ReturnType<typeof useMetadataDraft>
    filling: boolean
}) {
    const { current, preferences, pending, reloading, schema, change, save } = state
    const [scopeMemory, setScopeMemory] = useState<ScopeMemory>()
    const fileSource = source.engine === "file"
    return (
        <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b px-3 py-2.5 md:px-5">
            <div className="flex min-w-0 flex-1 items-center gap-2">
                <MobileNavigation />
                <Button variant="ghost" size="sm" aria-label="返回数据源" title="返回数据源" onClick={onBack} disabled={pending || reloading}>
                    <ArrowLeft /><span className="hidden sm:inline">数据源</span>
                </Button>
                <ChevronRight aria-hidden className="hidden size-3.5 shrink-0 text-muted-foreground sm:block" />
                <h1 className="truncate text-base font-semibold" title={source.name}>{source.name}</h1>
                <span className="hidden rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground sm:block">{engineName[source.engine]}</span>
            </div>
            <div className="flex items-center gap-1 sm:gap-2">
                {current && preferences && <>
                    <SourceDefaults disabled={pending || filling || reloading || schema.isFetching || schema.isError} file={fileSource}
                        preferences={preferences} current={current} change={change} />
                    <SourceMetadataScope disabled={pending || filling || reloading || schema.isFetching || schema.isError}
                        memory={{ last: scopeMemory, remember: setScopeMemory }} revision={preferences.revision}
                        tables={current.tables} scope={preferences.aiScope}
                        onChange={aiScope => change(previous => ({ ...previous, aiScope }))} />
                    {current.catalog?.baseline === current.catalog?.version && <SourceImpactButton id={source.id}
                        disabled={pending || filling || reloading || schema.isFetching || schema.isError}
                        hasDraft={preferences !== current.preferences} />}
                </>}
                {fileSource && current?.fileRevision !== undefined && (
                    <Button size="sm" onClick={openImport} disabled={filling || save.isPending || schema.isFetching || schema.isError}>
                        添加或替换文件
                    </Button>
                )}
                <Button variant="outline" size="sm" title="刷新结构" aria-label={schema.isFetching ? "正在读取…" : "刷新结构"}
                    onClick={() => void schema.refetch()} disabled={schema.isFetching || pending || filling}>
                    <RefreshCw className={schema.isFetching ? "animate-spin" : ""} />
                    <span className="hidden sm:inline">{schema.isFetching ? "正在读取…" : "刷新结构"}</span>
                </Button>
            </div>
        </header>
    )
}

export function SourceMetadata(props: Props) {
    const { source, draft, importMessage, onBack, onAskTable } = props
    const client = useQueryClient()
    const [editing, setEditing] = useState(!!draft)
    const [importOpen, setImportOpen] = useState(false)
    const [updatingSource, setUpdatingSource] = useState(false)
    const [lastImport, setLastImport] = useState(importMessage)
    const fileSource = source.engine === "file"
    const status = useSourceDescriptions().progress.get(source.id)
    const filling = !!status?.busy
    const state = useMetadataDraft(props, updatingSource)
    const { schema, current, preferences, save, reloading, reloadAfterConflict, forms, updateForm, change } = state
    const incomplete = current?.warnings.some(({ code }) => code === "tables_truncated" || code === "columns_truncated")

    return (
        <div className="flex h-dvh min-h-[26rem] min-w-0 flex-col">
            <MetadataHeader source={source} onBack={onBack} openImport={() => setImportOpen(true)} state={state} filling={filling} />
            {status?.table && <div className="border-b bg-muted/40 px-4 py-1.5">
                <DescriptionStatus id={source.id} />
            </div>}
            {lastImport && <p role="status" className="px-4 py-2 text-sm text-success">{lastImport}</p>}
            {importOpen && current?.fileRevision !== undefined && (
                <FileImportDialog
                    existing={{
                        id: source.id,
                        name: source.name,
                        tableNames: current.tables.map((table) => table.name),
                        revision: current.fileRevision,
                    }}
                    onClose={() => setImportOpen(false)}
                    onPendingChange={setUpdatingSource}
                    onImported={(_, count) => {
                        setImportOpen(false)
                        setLastImport(`已更新文件数据源，本次导入 ${count} 张表。`)
                        refreshSourceContent(client, source.id)
                    }}
                />
            )}
            {schema.isPending ? (
                <p className="p-5 text-sm text-muted-foreground">正在读取数据源结构…</p>
            ) : schema.isError && !current ? (
                <div role="alert" className="m-4 rounded-lg border p-4 text-sm">
                    读取结构失败，请检查数据源连接和读取权限。
                    <Button className="ml-3" variant="outline" size="sm" onClick={() => void schema.refetch()}>
                        重试
                    </Button>
                </div>
            ) : current && preferences ? (
                <>
                    <MetadataEditor
                        sourceId={source.id}
                        current={current}
                        preferences={preferences}
                        forms={forms}
                        onFormChange={updateForm}
                        editing={editing}
                        toggleEdit={() => setEditing(!editing)}
                        hasDraft={!!draft}
                        onAskTable={!draft && !incomplete && schema.isSuccess && !schema.isFetching ? onAskTable : undefined}
                        fileSourceId={fileSource ? source.id : undefined}
                        refreshFailed={schema.isRefetchError}
                        saving={save.isPending || reloading || filling || (!!status?.table && schema.isFetching)}
                        onChange={change}
                    />
                    {(editing || draft || save.isSuccess) && (
                        <MetadataSaveActions draft={draft} save={save} fileSource={fileSource} reloading={reloading}
                            activatingPolicy={!hasAccessPolicy(current.preferences.access) && hasAccessPolicy(draft?.preferences.access)}
                            onReload={reloadAfterConflict} />
                    )}
                </>
            ) : null}
        </div>
    )
}

function MetadataSaveActions({
    draft,
    save,
    activatingPolicy,
    fileSource,
    reloading,
    onReload,
}: {
    draft?: MetadataDraft
    save: UseMutationResult<DatasourcePreferences, Error, MetadataDraft>
    activatingPolicy: boolean
    fileSource: boolean
    reloading: boolean
    onReload: () => void
}) {
    const conflict = save.isError && save.error instanceof ApiError && save.error.status === 409
    return (
        <div
            className="flex max-h-[30dvh] shrink-0 flex-wrap items-center justify-end gap-3 overflow-y-auto border-t bg-card px-4 py-2.5"
        >
            <Button className="order-last" disabled={!draft || save.isPending || reloading} onClick={() => draft && save.mutate(draft)}>
                {save.isPending ? "正在保存…" : "保存更改"}
            </Button>
            {activatingPolicy && <span role="status" className="mr-auto text-xs leading-5 text-warning">
                首次设置权限后，视图和生成列需单独授权，分区父表暂停读取。
            </span>}
            {draft && <span className="text-sm text-muted-foreground">有未保存的修改</span>}
            {save.isSuccess && !draft && (
                <span role="status" className="text-sm text-success">
                    已保存，刷新页面后仍会保留。
                </span>
            )}
            {save.isError && (
                <span role="alert" className="text-sm text-destructive">
                    {conflict
                        ? "其他页面已更新配置，当前输入仍保留。请先复制需要保留的内容，再读取最新配置。"
                        : fileSource && save.error instanceof ApiError
                          ? save.error.message
                          : "保存失败，当前输入仍保留，请检查连接或配置后重试。"}
                </span>
            )}
            {conflict && (
                <Button variant="outline" disabled={reloading} onClick={onReload}>
                    放弃本地修改并读取最新
                </Button>
            )}
        </div>
    )
}
