import { historyLookupSchema } from "./workspace-tool-input.js"

// A cursor always refers to the original position in this turn's projected list.
export const taskProgressPageSchema = historyLookupSchema.omit({ search: true })
