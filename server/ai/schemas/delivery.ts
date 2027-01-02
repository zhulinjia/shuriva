import { z } from "zod"

// Internal operation scope. Model calls carry only their actual mode or destination.
export type Delivery = { goal: "create" | "edit" | "query" | "mutation" | "dictionary"; allOrNothing?: true }
export const allOrNothingSchema = z.literal(true).optional().describe("仅用户明确要求一次完整交付工作台时使用。未完成时不得提交为最终稿。")
