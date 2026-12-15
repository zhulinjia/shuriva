import { readTableLayout } from "./stored-document.js"
import { z } from "zod"
import { workspaceDocumentSchema } from "../../../shared/schemas/workspace.js"

export const historyEntrySchema = z.strictObject({
    workspaceId: z.string().min(1),
    direction: z.enum(["undo", "redo"]),
    revision: z.number().int().nonnegative(),
    document: z.preprocess(readTableLayout, workspaceDocumentSchema),
    updatedAt: z.string().optional(),
    replacedBy: z.enum(["edit", "undo", "redo", "restore"]).optional(),
    restoredFrom: z.number().int().nonnegative().optional(),
})
