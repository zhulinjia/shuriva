import type { ComponentType } from "react"
import type { WorkspaceQuery } from "@shared/schemas/workspace"
import { blockRegistry, queryViews, type QueryViewType } from "@/components/workspace-blocks/registry"
import type { BlockConfig, QueryBlockProps } from "@/components/workspace-blocks/shared/types"
import type { Controls } from "@/components/workspace-blocks/shared/control-values"
import { getCountDisplayView } from "@/components/workspace-blocks/count/count-display-registry"
import { useWorkspaceComponent, type QueryContext } from "./use-workspace-component"

export function BoundCount({ context, component, controls, source, selected, editDisabled, onEdit }: {
    context: QueryContext
    component: BlockConfig<"count">
    controls: Controls
    source?: string
    selected: boolean
    editDisabled: boolean
    onEdit: () => void
}) {
    const enabled = !component.display || Boolean(getCountDisplayView(component.display.type))
    const result = useWorkspaceComponent(context, component.id, { controls }, { enabled })
    return (
        <blockRegistry.count
            component={component}
            result={result}
            source={source}
            selected={selected}
            editDisabled={editDisabled}
            onEdit={context.scope.kind === "version" ? undefined : onEdit}
        />
    )
}

export function BoundQuery<T extends QueryViewType>({ context, component, query, source }: {
    context: QueryContext
    component: BlockConfig<T> & { type: T }
    query: WorkspaceQuery
    source?: string
}) {
    const result = useWorkspaceComponent(context, component.id, {})
    const type: T = component.type
    const View: ComponentType<QueryBlockProps<T>> = queryViews[type]
    return <View component={component} query={query} source={source} result={result} />
}
