export const tableTones = ["gray", "blue", "green", "red", "orange", "gold", "purple"] as const
export type TableTone = (typeof tableTones)[number]
export const tableToneLabels: Record<TableTone, string> = {
    gray: "灰色", blue: "蓝色", green: "绿色", red: "红色", orange: "橙色", gold: "金色", purple: "紫色",
}
