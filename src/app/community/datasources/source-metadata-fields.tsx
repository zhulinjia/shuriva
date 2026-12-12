import { memo } from "react"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import type { DatasourceColumn, DatasourcePreferences, DatasourceTable } from "@shared/schemas/datasource-metadata"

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

function setScopeTable(preferences: DatasourcePreferences, table: DatasourceTable, columns: string[]) {
    return {
        ...preferences,
        aiScope: {
            mode: "selected" as const,
            tables: [
                ...preferences.aiScope.tables.filter((item) => item.name !== table.name),
                ...(columns.length ? [{ name: table.name, columns }] : []),
            ],
        },
    }
}

export function SourceMetadataFields({
    table: active,
    preferences,
    onChange: change,
}: {
    table: DatasourceTable
    preferences: DatasourcePreferences
    onChange: (update: (previous: DatasourcePreferences) => DatasourcePreferences) => void
}) {
    const notes = preferences.tables.find((table) => table.name === active.name)
    const selected = preferences.aiScope.tables.find((table) => table.name === active.name)
    const descriptions = new Map(notes?.columns.map((column) => [column.name, column.description]))
    const selectedColumns = new Set(selected?.columns)
    const selectedCount = active.columns.filter((column) => selectedColumns.has(column.name)).length
    const changeColumnNote = (name: string, description: string) =>
        change((previous) =>
            replaceTableNote(previous, active.name, (note) => ({
                ...note,
                columns: setNote(note.columns, { name, description }),
            })),
        )
    const changeColumnScope = (name: string, checked: boolean) =>
        change((previous) => {
            const columns = previous.aiScope.tables.find((table) => table.name === active.name)?.columns ?? []
            return setScopeTable(previous, active, checked ? [...columns, name] : columns.filter((column) => column !== name))
        })
    const changeTableNote = (description: string) =>
        change((previous) => replaceTableNote(previous, active.name, (note) => ({ ...note, description })))
    return (
        <>
            <section className="rounded-lg border bg-card p-4 md:p-5">
                <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0">
                        <h2 className="break-all text-lg font-semibold">{active.name}</h2>
                        <p className="mt-1 text-xs text-muted-foreground">
                            {active.kind === "view" ? "视图" : active.kind === "table" ? "表" : "表或视图"} · {active.columns.length} 个字段
                        </p>
                    </div>
                    {preferences.aiScope.mode === "selected" && (
                        <label className="flex items-center gap-2 text-sm">
                            <input
                                type="checkbox"
                                checked={active.columns.length > 0 && selectedCount === active.columns.length}
                                onChange={(event) => {
                                    const columns = event.target.checked ? active.columns.map((column) => column.name) : []
                                    change((previous) => setScopeTable(previous, active, columns))
                                }}
                            />
                            全选此表字段（
                            {selectedCount}/{active.columns.length}）
                        </label>
                    )}
                </div>
                {active.comment && <p className="mt-3 text-sm text-muted-foreground">数据库注释：{active.comment}</p>}
                <label className="mt-4 grid gap-1.5 text-sm">
                    表的业务说明
                    <Textarea
                        aria-label="表的业务说明"
                        value={notes?.description ?? ""}
                        maxLength={1500}
                        placeholder="例如：记录每笔订单的当前状态"
                        onChange={(event) => changeTableNote(event.target.value)}
                    />
                </label>
                <p className="mt-1 text-xs text-muted-foreground">填写后优先用于 AI 理解；只保存在 Shuriva，不修改原数据库。</p>
            </section>
            <section className="rounded-lg border bg-card p-4 md:p-5">
                <h2 className="font-medium">字段说明</h2>
                <div className="mt-3 divide-y">
                    {active.columns.map((column) => (
                        <ColumnField
                            key={column.name}
                            column={column}
                            description={descriptions.get(column.name) ?? ""}
                            selected={preferences.aiScope.mode === "selected" ? selectedColumns.has(column.name) : undefined}
                            onDescription={changeColumnNote}
                            onSelect={changeColumnScope}
                        />
                    ))}
                </div>
            </section>
        </>
    )
}

const ColumnField = memo(function ColumnField({ column, description, selected, onDescription, onSelect }: {
    column: DatasourceColumn
    description: string
    selected?: boolean
    onDescription: (column: string, description: string) => void
    onSelect: (column: string, checked: boolean) => void
}) {
    return (
        <div
            className="grid min-w-0 gap-2 py-3 sm:grid-cols-[minmax(150px,0.8fr)_minmax(180px,1.2fr)] sm:items-start"
        >
            <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                    {selected !== undefined && (
                        <input
                            type="checkbox"
                            aria-label={`允许 AI 使用字段 ${column.name}`}
                            checked={selected}
                            onChange={(event) => onSelect(column.name, event.target.checked)}
                        />
                    )}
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
                    <p className="mt-1 break-words text-xs text-muted-foreground">数据库注释：{column.comment}</p>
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
