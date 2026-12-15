import { Fragment, useRef, useState } from "react"
import { Search, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { NativeSelect } from "@/components/ui/native-select"
import { FilterDialog } from "./filter-dialog"
import { removeRule, ruleLabel, updateQuery, type SearchProps } from "./rules"

function QuickSearch(props: SearchProps) {
    const { fields, columns } = props
    const current = props.value?.search
    const [term, setTerm] = useState(current?.value ?? "")
    const [scope, setScope] = useState(current?.fields.length === 1 ? current.fields[0] : "")
    const [problem, setProblem] = useState<string>()
    const selected = fields.includes(scope) ? scope : ""
    const input = useRef<HTMLInputElement>(null)
    function submit() {
        const value = term.trim()
        if (!value && !current) {
            setProblem("请输入搜索内容。")
            input.current?.focus()
            return
        }
        const search = value ? { fields: selected ? [selected] : [...fields], value } : undefined
        const issue = updateQuery(props, { search })
        setProblem(issue)
        if (issue) input.current?.focus()
    }
    return (
        <form
            className="flex min-w-0 flex-1 flex-wrap items-center gap-y-1"
            onSubmit={(event) => { event.preventDefault(); submit() }}
        >
            <NativeSelect
                size="sm" aria-label="搜索范围" className="w-23 rounded-r-none border-r-0" value={selected}
                onChange={(event) => setScope(event.target.value)}
            >
                <option value="">可见列</option>
                {fields.map((field) => (
                    <option key={field} value={field}>{columns?.find((item) => item.field === field)?.label ?? field}</option>
                ))}
            </NativeSelect>
            <div className="relative min-w-24 flex-1">
                <Input
                    ref={input}
                    type="search"
                    aria-label="搜索表格"
                    placeholder="搜索原值"
                    className="h-7 rounded-l-none pr-7 text-xs"
                    value={term}
                    onChange={(event) => {
                        const next = event.target.value
                        setTerm(next)
                        setProblem(undefined)
                        if (!next && current) updateQuery(props, { search: undefined })
                    }}
                />
                <Button
                    type="submit" variant="ghost" size="icon-sm" aria-label="执行搜索"
                    className="absolute top-0 right-0"
                ><Search /></Button>
            </div>
            {problem && <p role="alert" className="w-full text-xs text-destructive">{problem}</p>}
        </form>
    )
}

function FilterChip({ label, remove }: { label: string; remove: () => void }) {
    return (
        <Button
            type="button" size="xs" variant="secondary" className="max-w-full"
            title={label} aria-label={"移除 " + label} onClick={remove}
        ><span className="truncate">{label}</span><X /></Button>
    )
}

export function TableSearch(props: SearchProps) {
    const { columns, value } = props
    const { search, where } = value ?? {}
    const searchScope = search?.fields.length === 1
        ? columns?.find(({ field }) => field === search.fields[0])?.label ?? search.fields[0]
        : search?.fields.length + " 列"
    return (
        <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1">
            <QuickSearch key={JSON.stringify(search ?? null)} {...props} />
            <FilterDialog {...props} />
            {(search || where) && (
                <div className="flex max-w-full basis-full flex-wrap items-center gap-1 text-xs text-muted-foreground" aria-label="已生效条件">
                    {search && <FilterChip label={searchScope + " 搜索 " + search.value} remove={() => updateQuery(props, { search: undefined })} />}
                    {where?.groups.map((group, i) => (
                        <Fragment key={i}>
                            {i > 0 && (where.join === "and" ? "且" : "或")}
                            <div className="flex max-w-full flex-wrap items-center gap-1 rounded-md border px-1 py-0.5">
                                {group.rules.map((rule, j) => (
                                    <Fragment key={j}>
                                        {j > 0 && (group.join === "and" ? "且" : "或")}
                                        <FilterChip
                                            label={ruleLabel(rule, columns?.find((item) => item.field === rule.field))}
                                            remove={() => updateQuery(props, { where: removeRule(where, i, j) })}
                                        />
                                    </Fragment>
                                ))}
                            </div>
                        </Fragment>
                    ))}
                </div>
            )}
        </div>
    )
}
