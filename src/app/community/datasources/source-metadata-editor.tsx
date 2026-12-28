import { memo, useMemo, useState } from "react"
import { PanelsTopLeft, Search, Table2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import type { DatasourcePreferences, DatasourceSchema, DatasourceTable } from "@shared/schemas/datasource-metadata"
import { SourceTable } from "./source-table"
import type { RelationForm } from "./source-relations"
import { selectable, selectTables } from "./field-permission-model"
import { SchemaFieldIndex } from "./schema-field-index"
import { StructureChanges } from "./source-settings"

type EditorProps = {
    sourceId: string
    current: DatasourceSchema
    preferences: DatasourcePreferences
    forms: ReadonlyMap<string, RelationForm>
    onFormChange: (key: string, input?: RelationForm) => void
    editing: boolean
    toggleEdit: () => void
    hasDraft: boolean
    onAskTable?: (table: string) => void
    fileSourceId?: string
    refreshFailed: boolean
    saving: boolean
    onChange: (update: (previous: DatasourcePreferences) => DatasourcePreferences) => void
}

function useTableSelection({ current, editing, hasDraft, forms }: EditorProps) {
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
    return { tables, matches, active, outsideSearch, search, term, formKey, changeSearch, setSearch,
        detailOpen, setDetailOpen, setTableName }
}

function useStructureChanges({ current, preferences }: EditorProps) {
    const { tables } = current
    const structure = useMemo(() => new SchemaFieldIndex(tables), [tables])
    const stale = preferences.access.tables.filter(rule => !structure.hasTable(rule.name) ||
        rule.columns.some(column => !structure.hasColumn(rule.name, column.name)))
    const staleNotes = preferences.tables.some((note) => structure.isStaleNote(note))
    const missingSourceRelations = preferences.relations.filter((relation) => !structure.hasTable(relation.fromTable))
    return { stale, staleNotes, missingSourceRelations }
}

function MetadataWarnings({ editor, changes }: { editor: EditorProps; changes: ReturnType<typeof useStructureChanges> }) {
    const { sourceId, current, preferences, onChange: change, hasDraft, refreshFailed } = editor
    const { stale, staleNotes, missingSourceRelations } = changes
    const changeRelations = (relations: DatasourcePreferences["relations"]) => change((previous) => ({ ...previous, relations }))
    return (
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

            <StructureChanges stale={stale} id={sourceId} current={current} change={change} hasDraft={hasDraft} />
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
    )
}

export function MetadataEditor(props: EditorProps) {
    const { sourceId, current, preferences, forms, onFormChange, editing, toggleEdit, hasDraft, onAskTable, fileSourceId,
        refreshFailed, saving, onChange: change } = props
    const { tables, matches, active, outsideSearch, search, term, formKey, changeSearch, setSearch,
        detailOpen, setDetailOpen, setTableName } = useTableSelection(props)
    const changes = useStructureChanges(props)
    return (
        <fieldset disabled={saving} className="flex min-h-0 min-w-0 flex-1 flex-col">
            <MetadataWarnings editor={props} changes={changes} />
            <div className="grid min-h-0 min-w-0 flex-1 grid-rows-[minmax(0,1fr)] overflow-hidden bg-card lg:grid-cols-[clamp(190px,18vw,268px)_minmax(0,1fr)]">
                <div className={detailOpen && active ? "hidden min-h-0 min-w-0 lg:block" : "min-h-0 min-w-0"}>
                    <TableNavigation
                        tables={matches}
                        access={preferences.access}
                        toggle={(list, enabled) => change(previous => ({ ...previous, access: selectTables(previous.access, list, enabled) }))}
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
                            relation={forms.get(formKey(active))} onRelation={input => onFormChange(formKey(active), input)}
                            staleAccess={!!changes.stale.length} refreshFailed={refreshFailed}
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

const TableNavigation = memo(function TableNavigation({ tables, total, activeName, onSelect, search, onSearch, access, toggle }: {
    access: DatasourcePreferences["access"]
    toggle: (tables: DatasourceTable[], enabled: boolean) => void
    total: number
    search: string
    onSearch: (value: string) => void
    tables: DatasourceTable[]
    activeName?: string
    onSelect: (table: string) => void
}) {
    const selected = new Set(access.tables.map(table => table.name))
    const available = tables.filter(selectable)
    const count = available.filter(table => selected.has(table.name)).length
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
            {!!available.length && <label className="mx-3 mb-2 flex items-center gap-2 text-xs text-muted-foreground">
                <input type="checkbox" className="size-4 accent-primary" aria-label="允许读取当前结果中的全部表和字段"
                    checked={count === available.length}
                    ref={input => { if (input) input.indeterminate = count > 0 && count < available.length }}
                    onChange={event => toggle(available, event.target.checked)} />
                允许读取当前表及字段 · {count}/{available.length}
            </label>}
            {tables.length ? (
                <ul className="relative min-h-0 flex-1 space-y-0.5 overflow-y-auto overscroll-contain px-2 pb-2">
                    {tables.map((table) => (
                        <li key={table.name} className="flex items-center gap-1 pl-1">
                            <input type="checkbox" className="size-4 shrink-0 accent-primary"
                                aria-label={"允许读取 " + table.name} checked={selected.has(table.name)}
                                disabled={!selectable(table)} onChange={event => toggle([table], event.target.checked)} />
                            <button
                                type="button"
                                onClick={() => onSelect(table.name)}
                                aria-current={activeName === table.name ? "true" : undefined}
                                title={table.name}
                                className={`relative flex min-w-0 flex-1 items-center gap-2 rounded-md px-2.5 py-2 text-left text-sm hover:bg-muted ${activeName === table.name ? "bg-primary/10 font-medium text-primary" : ""}`}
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
