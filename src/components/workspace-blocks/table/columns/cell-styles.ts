import type { CSSProperties } from "react"
import type { WorkspaceTableColumn as Column } from "@shared/schemas/workspace"
import { defaultColumnWidth, type ColumnPosition } from "./geometry"

export function position({ left, right }: { left?: number; right?: number }): CSSProperties {
    return left !== undefined || right !== undefined ? { position: "sticky", zIndex: 1, left, right } : {}
}

// Share styles per column. Data cells don't need the generic checkbox :has() or
// data-slot sibling selectors, both costly across thousands of native cells.
export function cellStyles(visible: readonly Column[], slots: ColumnPosition[] | undefined, padding: string, rowLayout: boolean) {
    return visible.map(({ align, wrap }, index) => {
        const slot = slots?.[index]
        // The fixed row distributes spare space evenly across all default-width cells.
        const width = rowLayout && slot?.width !== defaultColumnWidth ? slot?.width : undefined
        const sticky = slot?.left !== undefined || slot?.right !== undefined
        return {
            className: `workspace-value-cell ${padding}${wrap === false ? " truncate [&>*]:whitespace-nowrap" : " whitespace-normal wrap-anywhere"}`,
            style: slot && (sticky || width !== undefined) ? { ...position(slot), width, textAlign: align }
                : align ? { textAlign: align } : undefined,
        }
    })
}
