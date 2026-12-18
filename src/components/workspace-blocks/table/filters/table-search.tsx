import { Fragment, useState } from "react"
import { X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { FilterDialog } from "./filter-dialog"
import { removeRule, ruleLabel, updateQuery, type SearchProps, type Where } from "./rules"
import { SearchInput } from "./search-input"

function FilterChip({ label, remove }: { label: string; remove: () => void }) {
    return (
        <Button
            type="button" size="xs" variant="secondary" className="max-w-full"
            title={label} aria-label={"移除 " + label} onClick={remove}
        ><span className="truncate">{label}</span><X /></Button>
    )
}

function AppliedGroups({ where, ...props }: SearchProps & { where: Where }) {
    return (
        <>
            {where.groups.map((group, i) => (
                <Fragment key={i}>
                    {i > 0 && (where.join === "and" ? "且" : "或")}
                    <div className="flex max-w-full flex-wrap items-center gap-1 rounded-md border px-1 py-0.5">
                        {group.rules.map((rule, j) => (
                            <Fragment key={j}>
                                {j > 0 && (group.join === "and" ? "且" : "或")}
                                <FilterChip
                                    label={ruleLabel(rule, props.columns?.find((item) => item.field === rule.field))}
                                    remove={() => updateQuery(props, { where: removeRule(where, i, j) })}
                                />
                            </Fragment>
                        ))}
                    </div>
                </Fragment>
            ))}
        </>
    )
}

export function TableSearch(props: SearchProps) {
    const { fields, columns, value } = props
    const { search, where } = value ?? {}
    const single = search?.fields.length === 1 ? search.fields[0] : ""
    const [applied, setApplied] = useState(search)
    const [scope, setScope] = useState(single)
    const [term, setTerm] = useState(search?.value ?? "")
    const [problem, setProblem] = useState<string>()
    if (search !== applied) {
        setApplied(search)
        setTerm(search?.value ?? "")
        setProblem(undefined)
        if (search) setScope(single)
    }

    const selected = fields.includes(scope) ? scope : ""
    const label = (field: string) => columns?.find((item) => item.field === field)?.label ?? field
    // A saved search may target a different set of columns than the current layout.
    const matches = selected ? single === selected
        : search?.fields.length === fields.length && fields.every((field) => search.fields.includes(field))
    const pending = search && (!matches || search.value !== term.trim())

    function submit(field = selected, text = term) {
        const value = text.trim()
        if (!value && !search) {
            setProblem("请输入搜索内容。")
            return
        }
        const next = value ? { fields: field ? [field] : [...fields], value } : undefined
        setProblem(updateQuery(props, { search: next }))
    }

    function removeAppliedSearch() {
        const issue = updateQuery(props, { search: undefined })
        setProblem(issue)
        // The chip removes the active condition. Keep a different, unsubmitted keyword.
        if (!issue && search?.value !== term.trim()) setApplied(undefined)
    }

    return (
        <div className="flex w-[22rem] max-w-full min-w-0 flex-wrap items-center gap-1 @max-[34rem]/table-header:order-first @max-[34rem]/table-header:w-full">
            <SearchInput
                fields={fields} label={label} scope={selected} term={term} allVisible
                onScope={(field) => {
                    setScope(field)
                    if (search && term.trim() === search.value) submit(field)
                }}
                onTerm={(text) => {
                    setTerm(text)
                    setProblem(undefined)
                    if (!text && search) submit(selected, "")
                }}
                onSubmit={() => submit()}
            />
            <FilterDialog {...props} />
            {problem && <p role="alert" className="basis-full text-xs text-destructive">{problem}</p>}
            {(pending || where) && (
                <div className="flex min-w-0 basis-full flex-wrap items-center gap-1 text-xs text-muted-foreground" aria-label="已生效条件">
                    {pending && <FilterChip
                        label={(single ? label(single) : search.fields.length + " 列") + " 搜索 " + search.value}
                        remove={removeAppliedSearch}
                    />}
                    {where && <AppliedGroups {...props} where={where} />}
                </div>
            )}
        </div>
    )
}
