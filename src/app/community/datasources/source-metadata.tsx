import { MobileNavigation } from "../layout/community-sidebar"
import type { PublicDatasource } from "@shared/schemas/datasource"
import { schemaQueryKey, refreshSourceContent, updateSourcePreferencesCache } from "../queries"
import { memo, useMemo, useState, type SetStateAction } from "react"
import { replaceEqualDeep, useMutation, useQuery, useQueryClient, type UseMutationResult } from "@tanstack/react-query"
import { ArrowLeft, ChevronRight, PanelsTopLeft, RefreshCw, Search, Table2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { ApiError } from "@/services/api/http"
import { getDatasourceSchema, saveDatasourceMetadata } from "@/services/api/datasources"
import { useReportPending } from "../use-report-dirty"
import type { DatasourcePreferences, DatasourceSchema, DatasourceTable } from "@shared/schemas/datasource-metadata"
import { RebindSqlitePath } from "./rebind-sqlite-path"
import { FileImportDialog } from "./file-import-dialog"
import { removeDraftShells } from "./field-permission-model"
import { hasAccessPolicy } from "@shared/schemas/source-access"
import { DescriptionStatus } from "./source-descriptions"
import { useSourceDescriptions } from "./use-source-descriptions"
import { SourceDefaults } from "./source-defaults"
import { SourceMetadataScope, type ScopeMemory } from "./source-metadata-scope"
import { SourceTable, type TableInputs } from "./source-table"
import { engineName } from "./source-display"
import { SchemaFieldIndex } from "./schema-field-index"
import { StructureChanges } from "./source-settings"

type Props = {
    source: PublicDatasource
    importMessage?: string
    draft?: DatasourcePreferences
    onDraft: (draft: SetStateAction<DatasourcePreferences | null>) => void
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

export function SourceMetadata({ source, draft, importMessage, onDraft, onPendingChange, onBack, onAskTable }: Props) {
    const client = useQueryClient()
    const queryKey = schemaQueryKey(source.id)
    const schema = useQuery({ queryKey, queryFn: ({ signal }) => getDatasourceSchema(source.id, signal) })
    const [scopeMemory, setScopeMemory] = useState<ScopeMemory>()
    const [editing, setEditing] = useState(!!draft)
    const [importOpen, setImportOpen] = useState(false)
    const [updatingSource, setUpdatingSource] = useState(false)
    const [reloading, setReloading] = useState(false)
    const [lastImport, setLastImport] = useState(importMessage)
    // Only committed suggestions/relationships belong in preferences. Keep incomplete inputs local to this source.
    const [forms, setForms] = useState(() => new Map<string, TableInputs>())
    const fileSource = source.engine === "file"
    const save = useMutation({
        mutationFn: (value: DatasourcePreferences) => saveDatasourceMetadata(source.id, value),
        onSuccess: (preferences) => {
            updateSourcePreferencesCache(client, source, preferences)
            onDraft(null)
        },
    })
    const status = useSourceDescriptions().progress.get(source.id)
    const filling = !!status?.busy
    const pending = save.isPending || updatingSource
    useReportPending(pending, onPendingChange)
    const current = schema.data
    const incomplete = current?.warnings.some(({ code }) => code === "tables_truncated" || code === "columns_truncated")
    const preferences = draft ?? current?.preferences
    const original = current?.preferences
    const { reset, isIdle } = save
    const change = (update: (previous: DatasourcePreferences) => DatasourcePreferences) => {
        if (!original) return
        if (!isIdle) reset()
        onDraft((previous) => {
            const draft = update(previous ?? original)
            const next = { ...draft, access: removeDraftShells(original.access, draft.access) }
            return matchesSavedPreferences(original, next) ? null : next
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

    return (
        <div className="flex h-dvh min-h-[26rem] min-w-0 flex-col">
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
                    </>}
                    {fileSource && current?.fileRevision !== undefined && (
                        <Button size="sm" onClick={() => setImportOpen(true)} disabled={filling || save.isPending || schema.isFetching || schema.isError}>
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
            ) : schema.error instanceof ApiError && schema.error.code === "sqlite_path_requires_rebind" ? (
                <RebindSqlitePath
                    sourceId={source.id}
                    onPendingChange={setUpdatingSource}
                    onSaved={() => refreshSourceContent(client, source.id)}
                />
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
                            activatingPolicy={!hasAccessPolicy(current.preferences.access) && hasAccessPolicy(draft?.access)}
                            onReload={reloadAfterConflict} />
                    )}
                </>
            ) : null}
        </div>
    )
}

function MetadataEditor({
    sourceId,
    current,
    preferences,
    forms,
    onFormChange,
    editing,
    toggleEdit,
    hasDraft,
    onAskTable,
    fileSourceId,
    refreshFailed,
    saving,
    onChange: change,
}: {
    sourceId: string
    current: DatasourceSchema
    preferences: DatasourcePreferences
    forms: ReadonlyMap<string, TableInputs>
    onFormChange: (key: string, input: TableInputs) => void
    editing: boolean
    toggleEdit: () => void
    hasDraft: boolean
    onAskTable?: (table: string) => void
    fileSourceId?: string
    refreshFailed: boolean
    saving: boolean
    onChange: (update: (previous: DatasourcePreferences) => DatasourcePreferences) => void
}) {
    const changeRelations = (relations: DatasourcePreferences["relations"]) => change((previous) => ({ ...previous, relations }))
    const { tables } = current
    const [search, setSearch] = useState("")
    const [tableName, setTableName] = useState("")
    const [detailOpen, setDetailOpen] = useState(false)
    const formKey = (table: DatasourceTable) => JSON.stringify([table.name, table.fingerprint, current.fileRevision])
    const term = search.trim().toLocaleLowerCase()
    const matches = term ? tables.filter((table) => table.name.toLocaleLowerCase().includes(term)) : tables
    const selected = tables.find((table) => table.name === tableName)
    // A search must not silently redirect edits to another table.
    const initial = selected ?? tables[0]
    const pinned = editing || hasDraft || !!(initial && forms.has(formKey(initial)))
    const active = pinned ? initial : selected && matches.includes(selected) ? selected : matches[0]
    const outsideSearch = !!active && !matches.includes(active)
    function changeSearch(value: string) {
        if (!pinned) {
            const next = value.trim().toLocaleLowerCase()
            const match = tables.find((table) => table.name.toLocaleLowerCase().includes(next))
            if (match && !selected?.name.toLocaleLowerCase().includes(next)) setTableName(match.name)
        } else if (!selected && active) {
            setTableName(active.name)
        }
        setSearch(value)
    }
    const structure = useMemo(() => new SchemaFieldIndex(tables), [tables])
    const stale = preferences.access?.tables.filter(rule => !structure.hasTable(rule.name) ||
        rule.columns?.some(column => !structure.hasColumn(rule.name, column.name)) ||
        (rule.row && !structure.hasColumn(rule.name, rule.row.field))) ?? []
    const staleNotes = preferences.tables.some((note) => structure.isStaleNote(note))
    const missingSourceRelations = preferences.relations.filter((relation) => !structure.hasTable(relation.fromTable))

    return (
        <fieldset disabled={saving} className="flex min-h-0 min-w-0 flex-1 flex-col">
            <div className="max-h-[25dvh] shrink-0 overflow-y-auto empty:hidden">
                {refreshFailed && (
                    <p role="alert" className="p-3 text-sm text-destructive">
                        刷新失败，显示上次读取的结构。请检查连接后重试。
                    </p>
                )}
                {current.warnings.map((warning) => (
                    <p
                        role="alert"
                        key={warning.code}
                        className="border-b border-warning-border bg-warning-soft px-4 py-2 text-sm text-warning"
                    >
                        {warning.message}
                    </p>
                ))}
                {current.warnings.some((warning) => warning.code === "tables_truncated" || warning.code === "columns_truncated") && (
                    <p className="p-3 text-sm text-muted-foreground">结构读取不完整时，暂不能使用该数据源生成或修改工作台。</p>
                )}
                {staleNotes && (
                    <p role="status" className="border-b p-3 text-sm">
                        数据库结构已有变化，部分已保存的说明对应的表或字段暂不可见。说明仍保留在 Shuriva 中。
                    </p>
                )}

                <StructureChanges stale={stale} id={sourceId} current={current} preferences={preferences} change={change} hasDraft={hasDraft} />
                {missingSourceRelations.length > 0 && (
                    <section className="border-b p-4 text-sm">
                        <p>以下关系的来源表暂不可见，已保留但不会提供给 AI：</p>
                        {missingSourceRelations.map((relation) => (
                            <div key={relation.id} className="mt-2 flex flex-wrap items-center justify-between gap-2">
                                <span className="break-all">
                                    {relation.fromTable} → {relation.toTable}
                                </span>
                                <Button
                                    variant="ghost"
                                    size="sm"
                                    onClick={() =>
                                        changeRelations(preferences.relations.filter((item) => item.id !== relation.id))
                                    }
                                >
                                    移除关系
                                </Button>
                            </div>
                        ))}
                    </section>
                )}
            </div>
            <div className="grid min-h-0 min-w-0 flex-1 grid-rows-[minmax(0,1fr)] overflow-hidden bg-card lg:grid-cols-[clamp(190px,18vw,268px)_minmax(0,1fr)]">
                <div className={detailOpen && active ? "hidden min-h-0 min-w-0 lg:block" : "min-h-0 min-w-0"}>
                    <TableNavigation
                        tables={matches}
                        total={tables.length}
                        activeName={active?.name}
                        search={search}
                        onSearch={changeSearch}
                        onSelect={(name) => {
                            setTableName(name)
                            setDetailOpen(true)
                        }}
                    />
                </div>
                {active ? (
                    <div className={`min-h-0 min-w-0 flex-col ${detailOpen ? "flex" : "hidden lg:flex"}`}>
                        {outsideSearch && (
                            <div role="status" className="flex max-h-24 shrink-0 flex-wrap items-center gap-2 overflow-y-auto border-b bg-warning-soft px-4 py-2 text-sm wrap-anywhere">
                                当前编辑的「{active.name}」不在搜索结果中。
                                <Button type="button" size="sm" variant="outline" onClick={() => setSearch("")}>返回当前表</Button>
                            </div>
                        )}
                        <SourceTable id={sourceId} current={current} preferences={preferences} table={active}
                            inputs={forms.get(formKey(active)) ?? {}} onInput={input => onFormChange(formKey(active), input)}
                            staleAccess={!!stale.length} refreshFailed={refreshFailed}
                            hasDraft={hasDraft} change={change} editing={editing} toggleEdit={toggleEdit}
                            ask={onAskTable && (() => onAskTable(active.name))} fileSourceId={fileSourceId}
                            onBack={() => setDetailOpen(false)} />
                    </div>
                ) : (
                    <div className="hidden place-self-center p-6 text-sm text-muted-foreground lg:block">
                        {term ? "请更换搜索词或清空搜索。" : "没有可浏览的字段。"}
                        {term && <Button type="button" size="sm" variant="outline" className="ml-2" onClick={() => changeSearch("")}>清空搜索</Button>}
                    </div>
                )}
            </div>
        </fieldset>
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
    draft?: DatasourcePreferences
    save: UseMutationResult<DatasourcePreferences, Error, DatasourcePreferences>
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

const TableNavigation = memo(function TableNavigation({ tables, total, activeName, onSelect, search, onSearch }: {
    total: number
    search: string
    onSearch: (value: string) => void
    tables: DatasourceTable[]
    activeName?: string
    onSelect: (table: string) => void
}) {
    return (
        <aside aria-label="表和视图" className="flex h-full min-h-0 min-w-0 flex-col bg-background/50 lg:border-r">
            <h2 className="flex items-center justify-between px-4 pt-3 text-sm font-medium">
                表和视图 <span className="text-xs font-normal text-muted-foreground">{search.trim() ? `${tables.length} / ${total}` : total}</span>
            </h2>
            <div className="relative m-3">
                <Search aria-hidden className="pointer-events-none absolute top-2 left-2.5 size-4 text-muted-foreground" />
                <Input type="search" className="bg-card pl-8" aria-label="搜索表或视图" placeholder="搜索表或视图"
                    value={search} onChange={event => onSearch(event.target.value)} />
            </div>
            {tables.length ? (
                <ul className="relative min-h-0 flex-1 space-y-0.5 overflow-y-auto overscroll-contain px-2 pb-2">
                    {tables.map((table) => (
                        <li key={table.name}>
                            <button
                                type="button"
                                onClick={() => onSelect(table.name)}
                                aria-current={activeName === table.name ? "true" : undefined}
                                title={table.name}
                                className={`relative flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left text-sm hover:bg-muted ${activeName === table.name ? "bg-primary/10 font-medium text-primary" : ""}`}
                            >
                                {table.kind === "view" ? <PanelsTopLeft aria-hidden className="size-4 shrink-0" /> : <Table2 aria-hidden className="size-4 shrink-0" />}
                                <span className="min-w-0 flex-1 truncate">{table.name}</span>
                                <span className="sr-only">{table.kind === "view" ? "视图" : "表"}</span>
                                <span className="text-xs font-normal text-muted-foreground tabular-nums">
                                    {table.columns.length}<span className="sr-only"> 字段</span>
                                </span>
                            </button>
                        </li>
                    ))}
                </ul>
            ) : (
                <p className="px-4 py-3 text-sm text-muted-foreground">
                    {total ? "没有匹配的表或视图。" : "没有读取到表或视图。"}
                </p>
            )}
        </aside>
    )
})
