import { useRef } from "react"
import { Search, X } from "lucide-react"
import { InputGroup, InputGroupButton, InputGroupInput } from "@/components/ui/input-group"
import { NativeSelect } from "@/components/ui/native-select"

type SearchInputProps = {
    fields: readonly string[]
    label: (field: string) => string
    scope: string
    term: string
    allVisible?: boolean
    onScope: (field: string) => void
    onTerm: (text: string) => void
    onSubmit: () => void
}

export function SearchInput({ fields, label, scope, term, allVisible, onScope, onTerm, onSubmit }: SearchInputProps) {
    const input = useRef<HTMLInputElement>(null)
    return (
        <form className="min-w-0 flex-1" onSubmit={(event) => {
            event.preventDefault()
            onSubmit()
            input.current?.focus()
        }}>
            <InputGroup aria-label="表格搜索" className="pr-1 focus-within:border-ring focus-within:ring-3 focus-within:ring-ring/50">
                <NativeSelect
                    size="sm" value={scope} title={scope ? label(scope) : "搜索所有可见列"}
                    aria-label={allVisible ? "搜索范围" : "搜索字段"}
                    className="w-24 max-w-[38%] shrink-0 [&>select]:truncate [&>select]:border-0 [&>select]:pr-6 [&>select]:text-xs [&>select]:focus-visible:ring-0 [&>svg]:right-1.5 [&>svg]:size-3.5"
                    onChange={(event) => onScope(event.target.value)}
                >
                    {allVisible && <option value="">可见列</option>}
                    {fields.map((field) => <option key={field} value={field}>{label(field)}</option>)}
                </NativeSelect>
                <span aria-hidden className="h-4 w-px shrink-0 bg-border" />
                <InputGroupInput
                    ref={input} type="search" value={term} placeholder="输入关键词"
                    aria-label={allVisible ? "搜索表格" : "搜索内容"}
                    className="h-7 px-2 text-xs md:text-xs [&::-webkit-search-cancel-button]:hidden"
                    onChange={(event) => onTerm(event.target.value)}
                />
                {term && (
                    <InputGroupButton size="icon-xs" aria-label="清空搜索" title="清空搜索" onClick={() => {
                        onTerm("")
                        input.current?.focus()
                    }}><X /></InputGroupButton>
                )}
                <InputGroupButton type="submit" size="icon-xs" aria-label={allVisible ? "执行搜索" : "搜索"} title="搜索（Enter）">
                    <Search />
                </InputGroupButton>
            </InputGroup>
        </form>
    )
}
