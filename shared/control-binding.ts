import type { WorkspaceControl } from "./schemas/workspace.js"

/** Labels are presentation only. Any new control property affects binding identity by default. */
export function controlBinding({ label: _label, ...binding }: WorkspaceControl) {
    return binding
}
