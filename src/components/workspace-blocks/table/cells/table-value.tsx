import { autoFoldAt } from "./text-preview"
import { Expandable } from "./expandable"
import { DisplayLabel } from "../../shared/display-label"
import type { DisplayResult } from "@shared/transform-result"

export function renderTableValue(text: string, appearance?: DisplayResult) {
    if (!appearance) return text.length > autoFoldAt ? <Expandable key={text} text={text} /> : text
    return <DisplayLabel text={text} appearance={appearance} />
}
