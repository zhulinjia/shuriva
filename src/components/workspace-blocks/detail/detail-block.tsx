import type { WorkspaceQuery } from "@shared/schemas/workspace"
import type { WorkspaceQueryRow } from "@shared/schemas/workspace-results"
import { indexLookupFields, isUnmatched } from "../shared/lookup-fields"
import { displayValue } from "../shared/display-value"
import { QueryBlock } from "../shared/query-content"
import { transformColumn, transformText } from "../shared/transform-display"
import type { BlockConfig, BlockResult, QueryBlockProps } from "../shared/types"

export function DetailBlock({ component, query, source, result }: QueryBlockProps<"detail">) {
    return (
        <QueryBlock title={component.title} source={source} query={query} result={result}>
            {(rows) => <WorkspaceDetailValues component={component} result={result} lookup={query.lookup} fields={query.fields} row={rows[0]!} />}
        </QueryBlock>
    )
}

type DetailProps = { fields: readonly string[]; row: WorkspaceQueryRow; lookup?: WorkspaceQuery["lookup"] } & (
    { component: BlockConfig<"detail">; result: BlockResult } | { component?: never; result?: never }
)

export function WorkspaceDetailValues({ fields, row, lookup, component, result }: DetailProps) {
    const lookupFields = indexLookupFields(fields, lookup)
    function value(field: string) {
        const transformed = component && transformColumn(component, field, result.transforms, 1)
        if (transformed) return transformText(transformed, 0)
        return isUnmatched(row, field, lookupFields) ? "未匹配" : displayValue(row[field])
    }
    return (
        <dl className="grid gap-3 p-5 sm:grid-cols-2">
            {fields.map((field) => (
                <div key={field}>
                    <dt className="text-xs text-muted-foreground">{field}</dt>
                    <dd className="mt-1 text-sm wrap-break-word">{value(field)}</dd>
                </div>
            ))}
        </dl>
    )
}
