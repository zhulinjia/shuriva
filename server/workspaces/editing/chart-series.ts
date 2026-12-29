import { isDeepStrictEqual as equal } from "node:util"
import type { WorkspaceDocument } from "../../../shared/schemas/workspace.js"

type Chart = Extract<WorkspaceDocument["components"][number], { type: "chart" }>

export function sameSeriesFields(from: Chart, to: Chart) {
    return from.splitBy === to.splitBy && equal(from.series?.map((s) => s.field), to.series?.map((s) => s.field))
}
