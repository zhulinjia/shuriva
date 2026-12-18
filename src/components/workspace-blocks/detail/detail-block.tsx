import type { WorkspaceQuery } from "@shared/schemas/workspace"
import type { WorkspaceQueryRow } from "@shared/schemas/workspace-results"
import { indexLookupFields, isUnmatched } from "../shared/lookup-fields"
import { formattedValue } from "../shared/scalar"
import type { ValueFormat } from "@shared/schemas/workspace-blocks/value-format"
import { QueryBlock } from "../shared/query-content"
import { transformColumn, transformText } from "../shared/transform-display"
import type { BlockConfig, BlockResult, QueryBlockProps } from "../shared/types"

export function DetailBlock({ component, query, source, result }: QueryBlockProps<"detail">) {
    return (
        <QueryBlock id={component.id} title={component.title} source={source} query={query} result={result}>
            {(rows) => <WorkspaceDetailValues component={component} result={result} lookup={query.lookup} fields={query.fields} row={rows[0]!} />}
        </QueryBlock>
    )
}

type DetailProps = { fields: readonly string[]; row: WorkspaceQueryRow; lookup?: WorkspaceQuery["lookup"] } & (
    { component: BlockConfig<"detail">; result: BlockResult } | { component?: never; result?: never }
)

export function WorkspaceDetailValues({ fields, row, lookup, component, result }: DetailProps) {
    const lookupFields = indexLookupFields(fields, lookup)
    function value(field: string, format?: ValueFormat) {
        const transformed = component && transformColumn(component, field, result.transforms, 1)
        if (transformed) return transformText(transformed, 0, format)
        return isUnmatched(row, field, lookupFields) ? "未匹配" : formattedValue(row[field], format)
    }
    const groups = component?.sections ?? []
    const seen = new Set(groups.flatMap(group => group.fields.map(item => item.field)))
    const other = fields.filter(field => !seen.has(field)).map(field => ({ field }))
    function list(items: { field: string; label?: string; format?: ValueFormat }[]) {
        return <dl className="grid gap-3 @min-[460px]/detail:grid-cols-2">
            {items.map(({ field, label, format }) => <div key={field} className="min-w-0 wrap-anywhere">
                <dt className="text-xs text-muted-foreground">{label ?? field}</dt>
                <dd className="mt-1 text-sm">{value(field, format)}</dd>
            </div>)}
        </dl>
    }
    return <div className="@container/detail grid gap-4 p-5">
        {groups.map(group => <div key={group.fields[0]!.field}>
            <h3 className="mb-3 border-b pb-2 text-sm font-medium wrap-anywhere">{group.title}</h3>
            {list(group.fields)}
        </div>)}
        {other.length > 0 && list(other)}
    </div>
}
