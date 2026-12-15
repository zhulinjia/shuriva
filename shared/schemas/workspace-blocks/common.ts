import { z } from "zod"

export { identifier } from "../workspace-query.js"
export const componentTitle = z.string().min(1).max(120)
