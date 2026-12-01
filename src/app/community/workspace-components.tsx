import type { LiveWorkspace } from "@/services/community-api"
import type { WorkspaceDocument } from "@/shared/workspace-schema"
import { LegacyWorkspaceComponent } from "./workspace-legacy-component"
import { InteractiveSingleValue, InteractiveWorkspaceTable } from "./workspace-runtime-components"

type DetailComponent = Extract<Extract<WorkspaceDocument, { version: 2 }>["components"][number], { type: "detail" }>
type SavedVersion = Pick<LiveWorkspace, "id" | "revision">

export function LiveWorkspaceComponents({
    document,
    savedVersion,
    sourceNames,
}: {
    document: WorkspaceDocument
    savedVersion?: SavedVersion
    sourceNames: ReadonlyMap<string, string>
}) {
    const queries = new Map(document.queries.map((query) => [query.id, query]))
    const showSource = new Set(document.queries.map((query) => query.datasourceId)).size > 1
    const linkedDetails = new Map<string, DetailComponent>()
    if (document.version === 2) {
        for (const component of document.components) {
            if (component.type === "detail" && component.rowFrom) linkedDetails.set(component.rowFrom.componentId, component)
        }
    }

    return (
        <div className="grid gap-4 p-5 md:p-7">
            {document.components.map((component) => {
                if (component.type === "placeholder") {
                    return (
                        <section key={component.id} className="min-w-0 rounded-lg border border-dashed border-border bg-muted/20 p-4">
                            <div className="flex flex-wrap items-center gap-2">
                                <h2 className="text-label font-medium">{component.title}</h2>
                                <span className="rounded-md border border-border px-1.5 py-0.5 text-caption text-muted-foreground">待接入</span>
                            </div>
                            <p className="mt-2 text-label leading-relaxed text-muted-foreground">{component.description}</p>
                        </section>
                    )
                }

                const query = queries.get(component.queryId)
                if (!query) return null

                const source = showSource ? sourceNames.get(query.datasourceId) : undefined
                if (document.version === 1) {
                    return (
                        <LegacyWorkspaceComponent
                            key={JSON.stringify([1, component.id, query])}
                            component={component}
                            query={query}
                            source={source}
                            savedVersion={savedVersion}
                        />
                    )
                }
                if (component.type === "table") {
                    const detail = linkedDetails.get(component.id)
                    const detailQuery = detail ? queries.get(detail.queryId) : undefined
                    return (
                        <InteractiveWorkspaceTable
                            key={JSON.stringify([2, component, query, detail, detailQuery])}
                            context={{ document, savedVersion }}
                            component={component}
                            query={query}
                            source={source}
                            linkedDetail={detail && detailQuery ? { component: detail, query: detailQuery } : undefined}
                        />
                    )
                }
                if (component.type === "detail" && "rowFrom" in component && component.rowFrom) return null
                return (
                    <InteractiveSingleValue
                        key={component.id}
                        context={{ document, savedVersion }}
                        component={component}
                        query={query}
                        source={source}
                    />
                )
            })}
        </div>
    )
}
