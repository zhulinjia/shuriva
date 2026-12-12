import { createContext, useContext } from "react"
import type { Context } from "react"
import type { ModuleAccess, OrderRecord, PermissionPolicy, Workspace } from "@/services/mock"
import type { DayFilter, OrderChannel, OrderSort } from "./order-selectors"

type OrdersTableView = {
    workspace: Workspace
    policy: PermissionPolicy | null
    orders: readonly OrderRecord[]
    access: ModuleAccess
    canExport: boolean
    showCost: boolean
    currentPage: number
    totalPages: number
    paged: OrderRecord[]
    filtered: OrderRecord[]
    setPage: (update: number | ((current: number) => number)) => void
    resetFilters: () => void
}

type OrdersFiltersView = {
    available: boolean
    search: string
    days: DayFilter
    channel: OrderChannel
    sort: OrderSort
    setSearch: (value: string) => void
    setDays: (value: DayFilter) => void
    setChannel: (value: OrderChannel) => void
    setSort: (value: OrderSort) => void
}

type OrdersSummary = {
    count: number
    totalAmount: number
    pendingCount: number
}

export const OrdersTableContext = createContext<OrdersTableView | null>(null)
export const OrdersFiltersContext = createContext<OrdersFiltersView | null>(null)
export const OrdersSummaryContext = createContext<OrdersSummary | null>(null)

export function useOrdersView<T>(context: Context<T | null>): T {
    const view = useContext(context)
    if (!view) throw new Error("useOrdersView must be used within OrdersViewProvider")
    return view
}
