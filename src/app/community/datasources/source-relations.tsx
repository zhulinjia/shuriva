import { createClientId } from "@/lib/client-id"
import type { FileRelationMapping } from "@shared/schemas/file-import"
import { memo, useState } from "react"
import { useMutation } from "@tanstack/react-query"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import type { DatasourcePreferences, DatasourceTable } from "@shared/schemas/datasource-metadata"
import { apiErrorMessage } from "@/services/api/http"
import { previewFileRelation } from "@/services/api/file-datasources"

export type RelationForm = {
    open: boolean
    targetName: string
    mappings: FileRelationMapping["mappings"]
    description: string
}

const empty: RelationForm = { open: false, targetName: "", mappings: [{ from: "", to: "" }], description: "" }

type Props = {
    draft?: RelationForm
    onDraft: (value?: RelationForm) => void
    table: DatasourceTable
    fileSourceId?: string
    tables: DatasourceTable[]
    relations: DatasourcePreferences["relations"]
    onChange: (value: DatasourcePreferences["relations"]) => void
}

const selectClass = "h-9 min-w-0 w-full rounded-md border bg-background px-2 text-sm"

function ConfirmedRelation({ relation, table, tables, onRemove }: Pick<Props, "table" | "tables"> & {
    relation: Props["relations"][number]
    onRemove: () => void
}) {
    const to = tables.find((item) => item.name === relation.toTable)
    const valid = Boolean(
        to &&
        relation.mappings.every(
            (mapping) =>
                table.columns.some((column) => column.name === mapping.from) &&
                to.columns.some((column) => column.name === mapping.to),
        ),
    )
    return (
        <div className="mt-3 rounded-md border p-3 text-sm">
            <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="min-w-0 break-all">
                    <span className="mr-2 rounded bg-muted px-1.5 py-0.5 text-xs">用户确认</span>
                    {relation.fromTable} → {relation.toTable}
                </span>
                <Button variant="ghost" size="sm" onClick={onRemove}>移除关系</Button>
            </div>
            <p className="mt-1 break-all text-xs text-muted-foreground">
                {relation.mappings.map((mapping) => `${mapping.from} → ${mapping.to}`).join("，")}
            </p>
            {relation.description && <p className="mt-1 break-words text-xs text-muted-foreground">{relation.description}</p>}
            {!valid && (
                <p role="status" className="mt-2 text-xs text-destructive">
                    关联的表或字段已不可见，请检查后重新添加。
                </p>
            )}
        </div>
    )
}

export const SourceRelations = memo(function SourceRelations({ table, tables, relations, onChange, fileSourceId, draft = empty, onDraft }: Props) {
    const showForm = draft.open
    function toggleForm() {
        const started = draft.targetName || draft.description || draft.mappings.some(pair => pair.from || pair.to)
        onDraft(showForm && !started ? undefined : { ...draft, open: !showForm })
    }
    const confirmed = relations.filter((relation) => relation.fromTable === table.name)
    const databaseRelations = table.relations ?? []
    return (
        <section className="p-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0 flex-1 basis-48">
                    <h2 className="font-medium">已定义的关系</h2>
                    <p className="mt-1 text-xs text-muted-foreground">
                        {fileSourceId
                            ? "按字段匹配同一数据源中的两张表。保存关系后，工作台可以从每一行查找对应的目标记录。"
                            : "每次查询可使用同一数据源内的一条数据库外键或已确认的关系。关联字段类型须相容，并匹配目标表的完整主键。"}
                    </p>
                </div>
                <Button variant="outline" size="sm" onClick={toggleForm}>
                    {showForm ? "取消添加" : "添加关系"}
                </Button>
            </div>
            {!databaseRelations.length && !confirmed.length && (
                <p className="mt-4 text-sm text-muted-foreground">没有读取到已声明的关系，可以根据业务手动添加。</p>
            )}
            {databaseRelations.map((relation, index) => (
                <div className="mt-3 rounded-md border p-3 text-sm" key={`${relation.name ?? "foreign-key"}-${index}`}>
                    <div className="flex flex-wrap items-center gap-2">
                        <span className="rounded bg-muted px-1.5 py-0.5 text-xs">数据库定义</span>
                        <span className="break-all font-medium">
                            {relation.fromTable} → {relation.toSchema && !relation.sameDatasource ? `${relation.toSchema}.` : ""}
                            {relation.toTable}
                        </span>
                    </div>
                    <p className="mt-1 break-all text-xs text-muted-foreground">
                        {relation.mappings.map((mapping) => `${mapping.from} → ${mapping.to ?? "目标字段未读取"}`).join("，")}
                    </p>
                    {!relation.sameDatasource && (
                        <p className="mt-1 text-xs text-muted-foreground">目标不在当前数据源范围内，不会用于 AI 关联。</p>
                    )}
                </div>
            ))}
            {confirmed.map(relation => (
                <ConfirmedRelation key={relation.id} relation={relation} table={table} tables={tables}
                    onRemove={() => onChange(relations.filter(item => item.id !== relation.id))} />
            ))}
            <AddRelationForm
                draft={draft}
                onDraft={onDraft}
                table={table}
                tables={tables}
                fileSourceId={fileSourceId}
                onAdd={(relation) => {
                    onChange([...relations, relation])
                    onDraft()
                }}
            />
        </section>
    )
})

type RelationFormProps = Pick<Props, "table" | "tables" | "fileSourceId" | "onDraft"> & {
    draft: RelationForm
    onAdd: (relation: Props["relations"][number]) => void
}

function useRelationPreview({ draft, onDraft, table, tables, fileSourceId, onAdd }: RelationFormProps) {
    const { targetName, mappings, description } = draft
    const [error, setError] = useState("")
    const target = tables.find((item) => item.name === targetName)
    const preview = useMutation({
        mutationFn: ({ id, relation }: { id: string; relation: FileRelationMapping }) => previewFileRelation(id, relation),
    })
    const currentPreview = preview.variables?.relation.toTable === targetName && preview.variables.relation.mappings === mappings
    const stats = currentPreview ? preview.data : undefined
    const invalidTarget = stats && (stats.duplicateKeys > 0 || stats.emptyTargetKeys > 0)

    function selectTarget(next: string) {
        const targetColumns = new Set(tables.find((item) => item.name === next)?.columns.map((column) => column.name))
        const matches = fileSourceId ? table.columns.filter((column) => targetColumns.has(column.name)) : []
        const suggested = matches.length === 1 ? matches[0].name : ""
        onDraft({ ...draft, targetName: next, mappings: [{ from: suggested, to: suggested }] })
        setError("")
    }

    const addRelation = () => {
        if (
            !target ||
            mappings.some((mapping) => !mapping.from || !mapping.to) ||
            new Set(mappings.map((mapping) => mapping.from)).size !== mappings.length ||
            new Set(mappings.map((mapping) => mapping.to)).size !== mappings.length
        ) {
            setError("请选择目标表及每组不同的关联字段。")
            return
        }
        if (fileSourceId && !stats) {
            setError("")
            preview.mutate({ id: fileSourceId, relation: { fromTable: table.name, toTable: target.name, mappings } })
            return
        }
        if (invalidTarget) return
        onAdd({ id: createClientId(), fromTable: table.name, toTable: target.name, mappings, description })
        setError("")
    }
    return { target, preview, currentPreview, stats, invalidTarget, error, selectTarget, addRelation }
}

function AddRelationForm(props: RelationFormProps) {
    const { draft, table, tables, onDraft, fileSourceId } = props
    const { targetName, mappings, description } = draft
    const { target, preview, currentPreview, stats, invalidTarget, error, selectTarget, addRelation } = useRelationPreview(props)
    // Keep the draft and its preview when the user closes and reopens the form.
    if (!draft.open) return null

    return (
        <fieldset disabled={preview.isPending} className="mt-4 min-w-0 space-y-3 rounded-md border bg-muted/20 p-3">
            <label className="grid gap-1.5 text-sm">
                目标表
                <select
                    aria-label="目标表"
                    className={selectClass}
                    value={targetName}
                    onChange={(event) => selectTarget(event.target.value)}
                >
                    <option value="">选择目标表</option>
                    {tables.filter((item) => !fileSourceId || item.name !== table.name).map((item) => (
                        <option key={item.name} value={item.name}>
                            {item.name}
                        </option>
                    ))}
                </select>
            </label>
            <RelationMappings table={table} target={target} mappings={mappings} onChange={next => onDraft({ ...draft, mappings: next })} />
            <label className="grid gap-1.5 text-sm">
                关系说明（选填）
                <Input
                    maxLength={1500}
                    placeholder="例如，订单属于对应的客户"
                    value={description}
                    onChange={(event) => onDraft({ ...draft, description: event.target.value })}
                />
            </label>
            {error && (
                <p role="alert" className="text-sm text-destructive">
                    {error}
                </p>
            )}
            {stats && (
                <div role="status" className="space-y-1 rounded-md border bg-background p-3 text-sm">
                    <p>来源共 {stats.sourceRows} 行，已匹配 {stats.matchedRows} 行，未匹配 {stats.unmatchedRows} 行，关联字段为空 {stats.emptyRows} 行。</p>
                    {invalidTarget ? (
                        <p className="break-words text-destructive">
                            目标字段有 {stats.duplicateKeys} 组重复值、{stats.emptyTargetKeys} 行空值。请修正目标表，或调整关联字段后重新预览。
                            {stats.duplicateExamples?.length ? `重复值示例：${stats.duplicateExamples.map((values) => values.join(" / ")).join("、")}。` : ""}
                        </p>
                    ) : <p className="text-muted-foreground">目标键唯一。未匹配的来源行会保留。</p>}
                </div>
            )}
            {currentPreview && preview.isError && (
                <p role="alert" className="text-sm text-destructive">{apiErrorMessage(preview.error, "关系预览失败，请重试。")}</p>
            )}
            <Button onClick={addRelation} disabled={!!invalidTarget || preview.isPending}>
                {preview.isPending ? "正在检查匹配…" : fileSourceId && !stats ? "预览匹配" : "确认添加关系"}
            </Button>
        </fieldset>
    )
}

function RelationMappings({
    table,
    target,
    mappings,
    onChange,
}: {
    table: DatasourceTable
    target?: DatasourceTable
    mappings: FileRelationMapping["mappings"]
    onChange: (mappings: FileRelationMapping["mappings"]) => void
}) {
    function update(index: number, field: "from" | "to", value: string) {
        onChange(mappings.map((item, position) => (position === index ? { ...item, [field]: value } : item)))
    }
    return (
        <>
            {mappings.map((mapping, index) => (
                <div key={index} className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]">
                    <label className="grid gap-1 text-xs text-muted-foreground">
                        本表字段
                        <select
                            className={selectClass}
                            aria-label={`第 ${index + 1} 组本表字段`}
                            value={mapping.from}
                            onChange={(event) => update(index, "from", event.target.value)}
                        >
                            <option value="">选择字段</option>
                            {table.columns.map((column) => (
                                <option key={column.name} value={column.name}>
                                    {column.name}
                                </option>
                            ))}
                        </select>
                    </label>
                    <label className="grid gap-1 text-xs text-muted-foreground">
                        目标表字段
                        <select
                            className={selectClass}
                            aria-label={`第 ${index + 1} 组目标表字段`}
                            value={mapping.to}
                            onChange={(event) => update(index, "to", event.target.value)}
                        >
                            <option value="">选择字段</option>
                            {target?.columns.map((column) => (
                                <option key={column.name} value={column.name}>
                                    {column.name}
                                </option>
                            ))}
                        </select>
                    </label>
                    {mappings.length > 1 && (
                        <Button
                            variant="ghost"
                            className="self-end"
                            onClick={() => onChange(mappings.filter((_, position) => position !== index))}
                        >
                            移除
                        </Button>
                    )}
                </div>
            ))}
            <Button
                variant="ghost"
                size="sm"
                disabled={mappings.length >= 20}
                onClick={() => onChange([...mappings, { from: "", to: "" }])}
            >
                添加一组字段
            </Button>
        </>
    )
}
