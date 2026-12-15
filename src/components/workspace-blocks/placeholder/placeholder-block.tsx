import type { BlockConfig } from "../shared/types"

export function PlaceholderBlock({ component }: { component: BlockConfig<"placeholder"> }) {
    return (
        <section className="min-w-0 rounded-lg border border-dashed border-border bg-muted/20 p-4">
            <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-label font-medium">{component.title}</h2>
                <span className="rounded-md border border-border px-1.5 py-0.5 text-caption text-muted-foreground">待接入</span>
            </div>
            <p className="mt-2 text-label leading-relaxed text-muted-foreground">{component.description}</p>
        </section>
    )
}
