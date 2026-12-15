import type { WorkspaceControl, WorkspaceRuntimeParams } from "@shared/schemas/workspace"

export function defaultControlValues(controls: readonly WorkspaceControl[]): NonNullable<WorkspaceRuntimeParams["controls"]> {
    const defaults: [string, string][] = []
    for (const control of controls) {
        if (control.defaultValue !== undefined) defaults.push([control.id, control.defaultValue])
    }
    return Object.fromEntries(defaults)
}

export type Controls = NonNullable<WorkspaceRuntimeParams["controls"]>

// The form emits controls in declaration order, including the bounds of each range.
export function retainControlValues(current: Controls, next: Controls) {
    return current === next || JSON.stringify(current) === JSON.stringify(next) ? current : next
}
