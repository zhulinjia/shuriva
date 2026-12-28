import { memo, useState } from "react"
import { useEventCallback } from "@/components/ui/use-event-callback"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import type { DatasourceColumn, DatasourcePreferences, DatasourceSchema, DatasourceTable } from "@shared/schemas/datasource-metadata"
import { SourceDictionaryDialog } from "./source-dictionary-dialog"

function setNote<T extends { name: string }>(notes: T[], value: T): T[] {
    const index = notes.findIndex((note) => note.name === value.name)
    return index === -1 ? [...notes, value] : notes.with(index, value)
}

function replaceTableNote(
    preferences: DatasourcePreferences,
    tableName: string,
    update: (note: DatasourcePreferences["tables"][number]) => DatasourcePreferences["tables"][number],
) {
    const existing = preferences.tables.find((table) => table.name === tableName) ?? { name: tableName, description: "", columns: [] }
    return { ...preferences, tables: setNote(preferences.tables, update(existing)) }
}

type ColumnNote = DatasourcePreferences["tables"][number]["columns"][number]

type DictionaryContext = { id: string; current: DatasourceSchema; blocked: boolean }

function FieldStructure({ columns, allowed, fieldNotes, table, dictionary }: {
    columns: DatasourceColumn[]
    allowed: (column: DatasourceColumn) => boolean
    fieldNotes: ReadonlyMap<string, ColumnNote>
    table: string
    dictionary: DictionaryContext
}) {
    const [field, setField] = useState<string>()
    const { id, current, blocked } = dictionary
    const summaries = new Map(current.dictionaries?.filter(item => item.table === table).map(item => [item.field, item]))
    const selected = field && summaries.get(field)
    function valueButton(column: DatasourceColumn) {
        const summary = summaries.get(column.name)
        if (!summary || !allowed(column)) return null
        const title = summary.disabled ? "取值显示已关闭" : summary.count ? summary.count + " 个取值" : "取值显示设置"
        return <button type="button" aria-haspopup="dialog" disabled={blocked} aria-label={column.name + " " + title}
            className="ml-1.5 rounded text-xs font-medium text-primary hover:underline focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
            title={blocked ? "请先保存更改或刷新结构" : "查看和修改取值显示"} onClick={() => setField(column.name)}>{title}</button>
    }
    return <>
        <table aria-label="字段结构" className="w-full table-fixed text-left text-label">
            <thead className="sticky top-0 z-10 border-y bg-muted text-xs text-muted-foreground">
                <tr>
                    <th scope="col" className="w-[39%] px-3 sm:w-[35%] py-2 font-medium">字段</th>
                    <th scope="col" className="w-[31%] px-2 sm:w-[30%] py-2 font-medium">类型</th>
                    <th scope="col" className="px-3 py-2 font-medium">说明</th>
                </tr>
            </thead>
            <tbody className="divide-y align-top wrap-anywhere">
                {columns.map((column) => (
                    <tr key={column.name}>
                        <th scope="row" className="px-3 py-2 font-medium">
                            {column.name}
                            {!!column.primaryKeyPosition && <span className="ml-1 text-xs text-muted-foreground">主键</span>}
                            {!allowed(column) && <span className="block text-xs text-muted-foreground">未开放读取</span>}
                            {fieldNotes.get(column.name)?.analysis?.sensitivity === "sensitive" &&
                                <span className="ml-1 inline-block rounded bg-warning-soft px-1 text-xs text-warning">敏感</span>}
                        </th>
                        <td className="px-2 py-2">
                            {column.type || "未声明"}
                            <span className="ml-1 inline-block text-xs text-muted-foreground">{[column.unique ? "唯一" : column.indexed && "索引",
                                column.generated && "生成列", column.hasDefault && "有默认值"].filter(Boolean).join(" · ")}</span>
                            {column.nullable !== undefined && (
                                <span className="ml-1 inline-block text-xs text-muted-foreground">{column.nullable ? "可空" : "非空"}</span>
                            )}
                        </td>
                        <td className="px-3 py-2 text-muted-foreground">
                            {fieldNotes.get(column.name)?.description || column.comment || (column.commentOmitted ? "原注释过长，已保留" : "—")}
                            {valueButton(column)}
                        </td>
                    </tr>
                ))}
            </tbody>
        </table>
        {selected && !blocked && columns.some(c => c.name === selected.field && allowed(c)) && (
            <SourceDictionaryDialog key={JSON.stringify([id, table, field, current.preferences.revision, current.fileRevision])}
                id={id} table={table} field={selected.field} metadataRevision={current.preferences.revision}
                fileRevision={current.fileRevision} onClose={() => setField(undefined)} />
        )}
    </>
}

export function SourceMetadataFields({
    table: active,
    tables,
    editing,
    dictionary,
    allowed,
    onChange: change,
}: MetadataFieldProps) {
    const { columns, fieldNotes, notes, filter, empty } = useFieldSearch(active, tables)
    const changeColumnNote = useEventCallback((name: string, description: string) =>
        change((previous) =>
            replaceTableNote(previous, active.name, (note) => ({
                ...note,
                columns: setNote(note.columns, { ...note.columns.find(column => column.name === name), name, description }),
            })),
        ))
    const changeTableNote = (description: string) =>
        change((previous) => replaceTableNote(previous, active.name, (note) => ({ ...note, description })))
    if (!editing) {
        const description = notes?.description || active.comment || (active.commentOmitted ? "原注释过长，已保留" : "")
        return (
            <section className="min-w-0">
                {(filter || description) && <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5">
                    {filter}
                    {description && <p className="min-w-0 flex-1 basis-52 text-sm wrap-anywhere text-muted-foreground">
                        <span className="mr-2 font-medium text-foreground">表说明</span>{description}
                    </p>}
                </div>}
                <FieldStructure columns={columns} allowed={allowed} fieldNotes={fieldNotes} table={active.name} dictionary={dictionary} />
                {empty}
            </section>
        )
    }

    return (
        <>
            <section className="space-y-2 px-4 py-3">
                {active.comment && <p className="mt-3 text-sm text-muted-foreground">数据库注释　{active.comment}</p>}
                <label className="grid gap-1.5 text-sm">
                    表的业务说明
                    <Textarea
                        aria-label="表的业务说明"
                        value={notes?.description ?? ""}
                        maxLength={1500}
                        placeholder="例如，记录每笔订单的当前状态"
                        onChange={(event) => changeTableNote(event.target.value)}
                    />
                </label>
                <p className="text-xs text-muted-foreground">说明只保存在 Shuriva，供 AI 理解业务含义。</p>
            </section>
            <section className="border-t px-4 py-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="font-medium">字段说明</h3>
                    {filter}
                </div>
                {empty}
                <div className="mt-1 divide-y">
                    {columns.map((column) => (
                        <ColumnField
                            key={column.name}
                            column={column}
                            description={fieldNotes.get(column.name)?.description ?? ""}
                            onDescription={changeColumnNote}
                        />
                    ))}
                </div>
            </section>
        </>
    )
}

type MetadataFieldProps = {
    table: DatasourceTable
    tables: DatasourcePreferences["tables"]
    editing: boolean
    dictionary: DictionaryContext
    allowed: (column: DatasourceColumn) => boolean
    onChange: (update: (previous: DatasourcePreferences) => DatasourcePreferences) => void
}

function useFieldSearch(active: DatasourceTable, tables: DatasourcePreferences["tables"]) {
    const [search, setSearch] = useState<{ text: string; names?: Set<string> }>({ text: "" })
    const notes = tables.find((table) => table.name === active.name)
    const fieldNotes = new Map(notes?.columns.map((column) => [column.name, column]))
    // Recompute on a search change only. Editing a matching description must not unmount its own input.
    function findColumns(text: string) {
        const term = text.trim().toLowerCase()
        const matches = active.columns.filter(column => column.name.toLowerCase().includes(term) ||
            (fieldNotes.get(column.name)?.description || column.comment)?.toLowerCase().includes(term))
        setSearch({ text, names: term ? new Set(matches.map(column => column.name)) : undefined })
    }
    const columns = search.names ? active.columns.filter(column => search.names?.has(column.name)) : active.columns
    const filter = active.columns.length > 8 || search.text ? (
        <Input type="search" className="w-full max-w-56" placeholder="搜索字段或说明" aria-label="搜索字段或说明"
            value={search.text} onChange={e => findColumns(e.target.value)} />
    ) : null
    const empty = !columns.length && <p className="p-4 text-center text-sm text-muted-foreground">{search.names ? "没有匹配的字段" : "没有读取到字段"}</p>
    return { columns, fieldNotes, notes, filter, empty }
}

const ColumnField = memo(function ColumnField({ column, description, onDescription }: {
    column: DatasourceColumn
    description: string
    onDescription: (column: string, description: string) => void
}) {
    return (
        <div
            className="grid min-w-0 gap-2 py-2 sm:grid-cols-[minmax(140px,0.8fr)_minmax(155px,1.2fr)] sm:items-center"
        >
            <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                    <span className="break-all text-sm font-medium">{column.name}</span>
                    {column.primaryKeyPosition && (
                        <span className="rounded bg-muted px-1.5 py-0.5 text-xs">
                            主键
                            {column.primaryKeyPosition > 1 ? ` ${column.primaryKeyPosition}` : ""}
                        </span>
                    )}
                </div>
                <p className="mt-1 break-all text-xs text-muted-foreground">
                    {column.type || "未声明类型"}
                    {column.nullable === false ? " · 非空" : column.nullable === true ? " · 可空" : ""}
                </p>
                {column.comment && (
                    <p className="mt-1 break-words text-xs text-muted-foreground">数据库注释　{column.comment}</p>
                )}
            </div>
            <Input
                aria-label={`字段 ${column.name} 的业务说明`}
                maxLength={1500}
                placeholder="补充字段业务含义"
                value={description}
                onChange={(event) => onDescription(column.name, event.target.value)}
            />
        </div>
    )
})
