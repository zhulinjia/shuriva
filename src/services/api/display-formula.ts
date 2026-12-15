import { displayFormulaResultSchema } from "@shared/schemas/display-formula"
import { api } from "./http"

export function checkDisplayFormula(source: string, signal: AbortSignal) {
    return api("/workspaces/display-formula", {
        method: "POST",
        body: { source },
        signal,
        response: { schema: displayFormulaResultSchema, message: "无法核对公式结果，请重试。" },
    })
}
