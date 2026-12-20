import { useLayoutEffect, useRef, useState } from "react"
import { useEventCallback } from "@/components/ui/use-event-callback"
import { ArrowLeft, MessageSquarePlus, Pencil } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { fieldContext } from "./field-permission-model"
import type { DatasourceColumn } from "@shared/schemas/datasource-metadata"
import { DescriptionAction } from "./source-descriptions"
import { SourceMetadataFields } from "./source-metadata-fields"
import { SourcePermissions } from "./source-permissions"
import { SourceRules, type RuleForm } from "./source-rules"
import { RelationSuggestions } from "./source-settings"
import { SourceRelations, type RelationForm } from "./source-relations"
import type { TableSettings } from "./source-settings-types"

export type TableInputs = { rule?: RuleForm; relation?: RelationForm }

type Props = TableSettings & {
    inputs: TableInputs
    onInput: (next: TableInputs) => void
    staleAccess: boolean
    refreshFailed: boolean
    editing: boolean
    toggleEdit: () => void
    ask?: () => void
    fileSourceId?: string
    onBack: () => void
}

const sections = [
    ["fields", "字段结构"], ["access", "权限与分析"], ["rules", "业务规则"], ["relations", "表关系"],
] as const

export function SourceTable({ editing, toggleEdit, ask, fileSourceId, onBack, inputs, onInput, staleAccess, refreshFailed, ...settings }: Props) {
    const { table, current, preferences, change } = settings
    const changePreferences = useEventCallback(change)
    const updateRule = useEventCallback((rule?: RuleForm) => onInput({ ...inputs, rule }))
    const updateRelation = useEventCallback((relation?: RelationForm) => onInput({ ...inputs, relation }))
    const changeRelations = useEventCallback((relations: TableSettings["preferences"]["relations"]) =>
        change(previous => ({ ...previous, relations })))
    const { access, aiScope } = preferences
    const context = fieldContext(table, { access, aiScope }, staleAccess)
    const allowed = (column: DatasourceColumn) => context.inspect(column).ai
    const canDescribe = table.columns.some(column => {
        const { ai, readable, field } = context.inspect(column)
        return ai && readable && !field?.mask
    })
    const visibleCount = table.columns.filter(allowed).length
    const [section, setSection] = useState("fields")
    const panels = useRef<HTMLDivElement>(null)
    // Keep unsaved inputs when changing tabs, but start each newly selected table at its first row.
    useLayoutEffect(() => {
        for (const panel of panels.current?.children ?? []) panel.scrollTop = 0
    }, [table.name])
    return (
        <Tabs value={section} onValueChange={value => setSection(String(value))}
            className="min-h-0 min-w-0 flex-1 gap-0 overflow-hidden">
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 px-3 pt-3 md:px-4">
                <div className="flex min-h-7 min-w-0 items-center gap-2">
                    <Button variant="outline" size="icon-sm" aria-label="返回表和视图" title="返回表和视图"
                        className="lg:hidden" onClick={onBack}><ArrowLeft /></Button>
                    <h2 className="truncate text-base font-semibold" title={table.name}>{table.name}</h2>
                    <span className="shrink-0 text-xs text-muted-foreground">
                        {table.kind === "view" && "视图 · "}{table.columns.length} 个字段 · {visibleCount ? `AI 可用 ${visibleCount} 个` : "未向 AI 开放"}
                    </span>
                </div>
                {section === "fields" && <div className="flex flex-wrap gap-1.5">
                    <DescriptionAction id={settings.id} label={table.name} disabled={refreshFailed}
                        draft={settings.hasDraft} restricted={!canDescribe}
                        table={{ name: table.name, revision: preferences.revision, fileRevision: current.fileRevision }} />
                    <Button variant="outline" size="sm" onClick={toggleEdit}>
                        {!editing && <Pencil aria-hidden />}{editing ? "预览结构" : "编辑说明"}
                    </Button>
                    {ask && !editing && visibleCount > 0 &&
                        <Button size="sm" onClick={ask}><MessageSquarePlus aria-hidden />用此表提问</Button>}
                </div>}
            </div>
            <TabsList aria-label="数据表设置" variant="line"
                className="my-1 w-full shrink-0 justify-start gap-0 px-1 md:gap-2 md:px-3">
                {sections.map(([key, title]) => (
                    <TabsTrigger key={key} value={key} className="px-1 text-xs sm:flex-none sm:px-2.5 sm:text-sm">
                        {title}
                    </TabsTrigger>
                ))}
            </TabsList>
            <div ref={panels} className="relative min-h-0 flex-1 border-t [&>[data-ending-style]]:hidden">
                <TabsContent value="fields" keepMounted className="h-full overflow-y-auto overscroll-contain">
                    <SourceMetadataFields key={table.name} table={table} tables={preferences.tables} editing={editing}
                        allowed={allowed} onChange={changePreferences} />
                </TabsContent>
                <TabsContent value="access" className="h-full min-w-0 overflow-auto overscroll-contain">
                    <SourcePermissions key={table.name} file={!!fileSourceId} context={context} {...settings} />
                </TabsContent>
                <TabsContent value="rules" keepMounted className="h-full overflow-y-auto overscroll-contain p-4">
                    <SourceRules key={table.name} table={table} current={current} change={changePreferences}
                        semantics={preferences.semantics} draft={inputs.rule} onDraft={updateRule} />
                </TabsContent>
                <TabsContent value="relations" keepMounted className="h-full overflow-y-auto overscroll-contain">
                    <SourceRelations key={JSON.stringify([table.name, current.fileRevision])}
                        draft={inputs.relation} onDraft={updateRelation}
                        fileSourceId={fileSourceId} table={table} tables={current.tables} relations={preferences.relations}
                        onChange={changeRelations} />
                    <RelationSuggestions id={settings.id} current={current} table={table} hasDraft={settings.hasDraft}
                        change={changePreferences} access={access} relations={preferences.relations} />
                </TabsContent>
            </div>
        </Tabs>
    )
}
