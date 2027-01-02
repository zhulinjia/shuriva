import type { ReactNode } from "react"

export function DetailFields<T extends { field: string; label?: string }>({ items, value }: {
    items: readonly T[]
    value: (field: string, item: T) => ReactNode
}) {
    return <dl className="grid gap-3 @min-[460px]/detail:grid-cols-2">
        {items.map(item => <div key={item.field} className="min-w-0 wrap-anywhere">
            <dt className="text-xs text-muted-foreground">{item.label ?? item.field}</dt>
            <dd className="mt-1 text-sm">{value(item.field, item)}</dd>
        </div>)}
    </dl>
}
