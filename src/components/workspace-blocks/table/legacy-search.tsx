import { useState } from "react"
import { SearchInput } from "./filters/search-input"

// v1 tables allow a single ad-hoc search, independent of v2 configured controls.
export function LegacySearch({ fields, onSearch }: {
    fields: readonly string[]
    onSearch: (filter?: { field: string; value: string }) => void
}) {
    const [scope, setScope] = useState(fields[0])
    const [term, setTerm] = useState("")
    const field = fields.includes(scope) ? scope : fields[0]
    return (
        <div className="flex w-72 max-w-full min-w-0">
            <SearchInput
                fields={fields} label={(name) => name} scope={field} term={term}
                onScope={setScope}
                onTerm={(text) => {
                    setTerm(text)
                    if (!text) onSearch()
                }}
                onSubmit={() => onSearch(term ? { field, value: term } : undefined)}
            />
        </div>
    )
}
