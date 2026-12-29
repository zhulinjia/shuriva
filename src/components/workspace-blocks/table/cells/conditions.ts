import type { TableTone } from "@shared/schemas/workspace-blocks/table-format"

export const toneClasses: Record<TableTone, string> = {
    gray: "bg-muted text-muted-foreground",
    blue: "bg-blue-100 text-blue-900 dark:bg-blue-900 dark:text-blue-100",
    green: "bg-emerald-100 text-emerald-900 dark:bg-emerald-900 dark:text-emerald-100",
    red: "bg-red-100 text-red-900 dark:bg-red-900 dark:text-red-100",
    orange: "bg-orange-100 text-orange-900 dark:bg-orange-900 dark:text-orange-100",
    gold: "bg-yellow-100 text-yellow-900 dark:bg-yellow-900 dark:text-yellow-100",
    purple: "bg-purple-100 text-purple-900 dark:bg-purple-900 dark:text-purple-100",
}
