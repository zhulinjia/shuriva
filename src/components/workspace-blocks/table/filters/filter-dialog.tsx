import { useImperativeHandle, useState } from "react"
import { ListFilter, Plus, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { NativeSelect } from "@/components/ui/native-select"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import { WORKSPACE_QUERY_FILTER_LIMIT, type TableFilterGroup, type TableFilterRule } from "@shared/schemas/table-query"
import { appendRule, makeRule, operations, selectOperator, updateQuery, type Join, type Operator, type SearchProps, type Where } from "./rules"
import { RuleValues } from "./rule-values"

function JoinControl({ label, join, change }: { label: string; join: Join; change: (join: Join) => void }) {
    return (
        <NativeSelect size="sm" aria-label={label} value={join} onChange={(event) => change(event.target.value as Join)}>
            <option value="and">全部满足</option>
            <option value="or">任一满足</option>
        </NativeSelect>
    )
}

function RuleEditor({ fields, columns, rule, change, remove }: Pick<SearchProps, "fields" | "columns"> & {
    rule: TableFilterRule; change: (rule: TableFilterRule) => void; remove: () => void
}) {
    const column = columns?.find(({ field }) => field === rule.field)
    const choices = Object.entries(operations).filter(([op]) => {
        if (column?.filter?.equalityOnly) return ["eq", "isNull", "notNull"].includes(op)
        if (column?.filter?.date) return !["emptyString", "notEmptyString"].includes(op)
        return true
    })
    return (
        <div className="flex items-start gap-1.5">
            <div className="grid min-w-0 flex-1 grid-cols-2 items-center gap-1.5 [&>*:nth-child(3)]:col-span-2 sm:grid-cols-[1fr_1fr_2fr] sm:[&>*:nth-child(3)]:col-span-1">
                <NativeSelect
                    className="w-full min-w-0" aria-label="筛选字段" value={rule.field}
                    onChange={(event) => change(makeRule(event.target.value))}
                >
                    {!fields.includes(rule.field) && <option disabled value={rule.field}>{columns?.find((item) => item.field === rule.field)?.label ?? rule.field}（已隐藏）</option>}
                    {fields.map((field) => (
                        <option key={field} value={field}>{columns?.find((item) => item.field === field)?.label ?? field}</option>
                    ))}
                </NativeSelect>
                <NativeSelect
                    className="w-full min-w-0" aria-label="筛选方式" value={selectOperator(rule)}
                    onChange={(event) => change(makeRule(rule.field, event.target.value as Operator))}
                >
                    {!choices.some(([op]) => op === selectOperator(rule)) &&
                        <option disabled value={selectOperator(rule)}>{operations[selectOperator(rule)]}</option>}
                    {choices.map(([op, label]) => <option key={op} value={op}>{label}</option>)}
                </NativeSelect>
                <RuleValues key={JSON.stringify([rule.field, rule.operator])}
                    rule={rule}
                    column={column}
                    onChange={(values) => change({ ...rule, values })}
                />
            </div>
            <Button type="button" size="icon-sm" variant="ghost" aria-label="移除条件" onClick={remove}><X /></Button>
        </div>
    )
}

function FilterGroup({ group, index, fields, columns, full, updateGroup, remove }: Pick<SearchProps, "fields" | "columns"> & {
    group: TableFilterGroup
    index: number
    full: boolean
    updateGroup: (next: TableFilterGroup) => void
    remove?: () => void
}) {
    const change = (rules: TableFilterRule[]) => updateGroup({ ...group, rules })
    return (
        <fieldset className="grid min-w-0 gap-2 rounded-lg border p-2">
            <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs font-medium">条件组 {index + 1}</span>
                {group.rules.length > 1 && <JoinControl
                    label={`组 ${index + 1} 匹配方式`} join={group.join}
                    change={(join) => updateGroup({ ...group, join })}
                />}
                <Button
                    type="button" size="xs" variant="ghost" className="ml-auto" disabled={full}
                    onClick={() => change([...group.rules, makeRule(fields[0])])}
                ><Plus />添加条件</Button>
                {remove && <Button
                    type="button" size="icon-xs" variant="ghost" aria-label={`移除条件组 ${index + 1}`}
                    onClick={remove}
                ><X /></Button>}
            </div>
            {group.rules.map((rule, r) => (
                <RuleEditor
                    key={r}
                    fields={fields}
                    columns={columns}
                    rule={rule}
                    remove={() => change(group.rules.filter((_, j) => j !== r))}
                    change={(next) => change(group.rules.map((item, j) => j === r ? next : item))}
                />
            ))}
        </fieldset>
    )
}

function newGroup(field: string): TableFilterGroup {
    return { join: "and", rules: [makeRule(field)] }
}

function activeWhere(draft: Where): Where | undefined {
    const groups = draft.groups.filter((group) => group.rules.length > 0)
    return groups.length ? { ...draft, groups } : undefined
}

export function FilterDialog(props: SearchProps) {
    const { fields, value } = props
    const [open, setOpen] = useState(false)
    const [draft, setDraft] = useState<Where>({ join: "and", groups: [] })
    const [problem, setProblem] = useState<string>()
    const applied = value?.where?.groups.reduce((n, group) => n + group.rules.length, 0) ?? 0
    const count = draft.groups.reduce((n, group) => n + group.rules.length, 0)
    const limit = WORKSPACE_QUERY_FILTER_LIMIT - (props.fixedCount ?? 0) - Number(Boolean(value?.search))
    const full = count >= limit
    function update(next: Where) {
        setProblem(undefined)
        setDraft(next)
    }
    useImperativeHandle(props.openFilter, () => field => {
        const next = appendRule(value?.where, makeRule(field))
        update(next && applied < limit ? next : value?.where ?? { join: "and", groups: [] })
        if (!next) setProblem("现有条件组之间为任一满足，请手动选择要添加条件的组。")
        setOpen(true)
    })
    function changeGroup(index: number, next: TableFilterGroup) {
        update({ ...draft, groups: draft.groups.map((group, i) => i === index ? next : group) })
    }
    function apply(where?: Where) {
        if (where?.groups.some(({ rules }) => rules.some((rule) => !fields.includes(rule.field)))) {
            setProblem("条件中有已隐藏的列，请重新显示该列，或更换字段。")
            return
        }
        const issue = updateQuery(props, { where })
        if (issue) setProblem(issue)
        else setOpen(false)
    }
    return (
        <Dialog open={open} onOpenChange={(next) => {
            if (next) update(value?.where ?? { join: "and", groups: [newGroup(fields[0])] })
            setOpen(next)
        }}>
            <DialogTrigger render={<Button type="button" variant={applied ? "secondary" : "ghost"} size="sm" aria-label="高级筛选" />}>
                <ListFilter aria-hidden />筛选{applied > 0 && <span>{applied}</span>}
            </DialogTrigger>
            <DialogContent className="flex max-h-[88dvh] flex-col sm:max-w-2xl">
                <DialogHeader className="shrink-0 pr-8">
                    <DialogTitle>高级筛选</DialogTitle>
                    <DialogDescription>按原始值筛选所有匹配记录。快捷日期按本机日历填入固定日期。</DialogDescription>
                </DialogHeader>
                <div className="grid min-h-0 min-w-0 gap-3 overflow-y-auto p-1">
                    {draft.groups.length > 1 && (
                        <div className="flex items-center gap-2">
                            条件组之间
                            <JoinControl label="条件组之间" join={draft.join} change={(join) => update({ ...draft, join })} />
                        </div>
                    )}
                    {draft.groups.map((group, index) => (
                        <FilterGroup key={index} index={index} fields={fields} columns={props.columns} group={group} full={full}
                            updateGroup={(next) => changeGroup(index, next)}
                            remove={draft.groups.length > 1
                                ? () => update({ ...draft, groups: draft.groups.filter((_, i) => i !== index) })
                                : undefined} />
                    ))}
                </div>
                {problem && <p role="alert" className="text-xs text-destructive">{problem}</p>}
                {full && <p role="status" className="text-xs text-muted-foreground">固定条件、搜索和筛选合计最多 {WORKSPACE_QUERY_FILTER_LIMIT} 项。</p>}
                <div className="flex shrink-0 flex-wrap items-center gap-2">
                    <Button
                        type="button" size="sm" variant="outline" disabled={full}
                        onClick={() => update({ ...draft, groups: [...draft.groups, newGroup(fields[0])] })}
                    ><Plus />添加条件组</Button>
                    <Button type="button" className="ml-auto" size="sm" variant="ghost" onClick={() => apply()}>清除筛选</Button>
                    <Button type="button" size="sm" onClick={() => apply(activeWhere(draft))}>应用条件</Button>
                </div>
            </DialogContent>
        </Dialog>
    )
}
