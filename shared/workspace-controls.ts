import type { WorkspaceControl } from "./schemas/workspace.js"

type ControlValueType = WorkspaceControl["valueType"]
export const workspaceControlTypes: Record<WorkspaceControl["operator"], readonly ControlValueType[]> = {
    contains: ["text"],
    eq: ["text", "integer", "number", "boolean", "date"],
    range: ["integer", "number", "date"],
}
export function supportsWorkspaceControl(operator: keyof typeof workspaceControlTypes, valueType: ControlValueType): boolean {
    return workspaceControlTypes[operator].includes(valueType)
}
