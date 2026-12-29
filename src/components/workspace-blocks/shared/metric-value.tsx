import { isDisplayResult } from "@shared/transform-result"
import type { TransformDisplay } from "./types"
import { DisplayLabel } from "./display-label"
import { displayValue } from "./display-value"
import { transformText } from "./transform-display"

export function WorkspaceMetricValue({ value, display }: { value: unknown; display?: TransformDisplay }) {
    const output = display?.state === "ready" ? display.values[0] : undefined
    return <p className="p-5 text-3xl font-semibold wrap-anywhere">
        <DisplayLabel text={display ? transformText(display, 0) : displayValue(value)}
            appearance={isDisplayResult(output) ? output : undefined} />
    </p>
}
