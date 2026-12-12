import type { WorkspaceDocument, WorkspaceQuery } from "@shared/schemas/workspace"
import { countDraftChanges } from "./count-draft-changes"

export function WorkspaceDraftChanges({
    previous,
    draft,
    sourceNames,
}: {
    previous: WorkspaceDocument
    draft: WorkspaceDocument
    sourceNames: ReadonlyMap<string, string>
}) {
    const previousComponents = new Map(previous.components.map((component) => [component.id, component]))
    const draftComponents = new Map(draft.components.map((component) => [component.id, component]))
    const changes = []
    for (const component of draft.components) {
        const original = previousComponents.get(component.id)
        const before = original && findQuery(previous, original)
        const after = findQuery(draft, component)
        if (JSON.stringify(original) === JSON.stringify(component) && JSON.stringify(before) === JSON.stringify(after)) continue

        const target = bindingName(after, sourceNames)
        const moved = before && after && (before.datasourceId !== after.datasourceId || before.table !== after.table)
        const binding = moved
            ? `${bindingName(before, sourceNames)} → ${target}`
            : before && after && JSON.stringify(before) !== JSON.stringify(after)
              ? `${target} · 查询条件或字段已更新`
              : target
        const details = original?.type === "count" && component.type === "count" ? countDraftChanges(original, component) : []
        changes.push({ id: component.id, action: original ? "更新" : "新增", title: component.title, binding, details })
    }
    for (const component of previous.components) {
        if (draftComponents.has(component.id)) continue
        changes.push({
            id: component.id,
            action: "移除",
            title: component.title,
            binding: bindingName(findQuery(previous, component), sourceNames),
            details: [],
        })
    }

    const titleChanged = previous.title !== draft.title
    const descriptionChanged = previous.description !== draft.description
    if (!titleChanged && !descriptionChanged && !changes.length) return null
    return (
        <details className="mt-4 rounded-lg border bg-card px-4 py-3 text-sm">
            <summary className="cursor-pointer font-medium">
                查看草稿变更{changes.length > 0 && <span className="ml-2 font-normal text-muted-foreground">{changes.length} 个组件</span>}
            </summary>
            <ul className="mt-2 grid gap-2">
                {titleChanged && <li>新标题：{draft.title}</li>}
                {descriptionChanged && <li>已更新工作台说明</li>}
                {changes.map(({ id, action, title, binding, details }) => (
                    <li key={id} className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                        <span className="text-muted-foreground">{action}</span>
                        <span className="wrap-break-word">{title}</span>
                        {binding && <span className="text-xs text-muted-foreground wrap-break-word">{binding}</span>}
                        {details.length > 0 && (
                            <span className="basis-full text-xs text-muted-foreground wrap-break-word">{details.join("。")}</span>
                        )}
                    </li>
                ))}
            </ul>
        </details>
    )
}

function findQuery(document: WorkspaceDocument, component: WorkspaceDocument["components"][number]) {
    return component.type === "placeholder" ? undefined : document.queries.find((query) => query.id === component.queryId)
}

function bindingName(query: WorkspaceQuery | undefined, sourceNames: ReadonlyMap<string, string>) {
    if (!query) return undefined
    const source = sourceNames.get(query.datasourceId)
    return source ? `${source} / ${query.table}` : query.table
}
