import type { ComponentType } from "react"
import type { WorkspaceQuery, WorkspaceRuntimeParams } from "@shared/schemas/workspace"
import { blockRegistry, queryViews, type QueryViewType } from "@/components/workspace-blocks/registry"
import type { BlockConfig, QueryBlockProps } from "@/components/workspace-blocks/shared/types"
import { getCountDisplayView } from "@/components/workspace-blocks/count/count-display-registry"
import { useWorkspaceComponent, type QueryContext } from "./use-workspace-component"

export function BoundCount({ context, component, source, link }: {
    context: QueryContext
    link?: WorkspaceRuntimeParams["link"]
    component: BlockConfig<"count">
    source?: string
}) {
    const enabled = !component.display || Boolean(getCountDisplayView(component.display.type))
    const result = useWorkspaceComponent(context, component.id, { link }, { enabled })
    return (
        <blockRegistry.count
            component={component}
            result={result}
            source={source}
        />
    )
}

export function BoundQuery<T extends QueryViewType>({ context, component, query, source, link }: {
    context: QueryContext
    link?: WorkspaceRuntimeParams["link"]
    component: BlockConfig<T> & { type: T }
    query: WorkspaceQuery
    source?: string
}) {
    const result = useWorkspaceComponent(context, component.id, { link })
    const type: T = component.type
    const View: ComponentType<QueryBlockProps<T>> = queryViews[type]
    return <View component={component} query={query} source={source} result={result} />
}
