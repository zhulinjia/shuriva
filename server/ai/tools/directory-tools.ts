import type { directoryToolLabels } from "../../../shared/assistant-tool-labels.js"
import type { directoryRead } from "./directory-read.js"
import { listDatasets } from "./list-datasets.js"

// This list controls registration, metadata lookup and batching. Reads which
// grant binding evidence or need other capabilities stay outside this list.
export const directoryTools = {
    [listDatasets.name]: listDatasets,
} satisfies Record<keyof typeof directoryToolLabels, ReturnType<typeof directoryRead>>

export function isDirectoryRead(tool: string): tool is keyof typeof directoryTools {
    return Object.hasOwn(directoryTools, tool)
}
