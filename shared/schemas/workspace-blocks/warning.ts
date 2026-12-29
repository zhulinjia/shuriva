import { z } from "zod"

export const warningDirections = {
    lt: { order: -1, label: "低于" },
    gt: { order: 1, label: "高于" },
} as const
export const warningOperatorSchema = z.enum(Object.keys(warningDirections) as (keyof typeof warningDirections)[])
export const defaultWarningOperator = "lt"
