import type { WorkspaceQuery } from "@shared/schemas/workspace"
import type { WorkspaceQueryRow } from "@shared/schemas/workspace-results"
import { indexLookupFields, isUnmatched } from "../shared/lookup-fields"
import { displayValue } from "../shared/display-value"
import { QueryBlock } from "../shared/query-content"
import type { QueryBlockProps } from "../shared/types"

export function DetailBlock({ component, query, source, result }: QueryBlockProps<"detail">) {
    return (
        <QueryBlock title={component.title} source={source} query={query} result={result}>
            {(rows) => <WorkspaceDetailValues lookup={query.lookup} fields={query.fields} row={rows[0]!} />}
        </QueryBlock>
    )
}

export function WorkspaceDetailValues({ fields, row, lookup }: { fields: readonly string[]; row: WorkspaceQueryRow; lookup?: WorkspaceQuery["lookup"] }) {
    const lookupFields = indexLookupFields(fields, lookup)
    return (
        <dl className="grid gap-3 p-5 sm:grid-cols-2">
            {fields.map((field) => (
                <div key={field}>
                    <dt className="text-xs text-muted-foreground">{field}</dt>
                    <dd className="mt-1 text-sm wrap-break-word">{isUnmatched(row, field, lookupFields) ? "未匹配" : displayValue(row[field])}</dd>
                </div>
            ))}
        </dl>
    )
}
