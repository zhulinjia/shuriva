import { useState, type ReactNode } from "react"
import type { Workspace, WorkspaceDataset } from "@/services/mock"
import {
  isOrderCostVisible,
  paginateOrders,
  selectOrders,
  type DayFilter,
  type OrderChannel,
  type OrderSort,
} from "./order-selectors"
import { OrdersFiltersContext, OrdersSummaryContext, OrdersTableContext } from "./orders-view-context"

type OrdersViewProviderProps = {
  workspace: Workspace
  dataset: WorkspaceDataset
  /** Effective customer id after validating it against the returned records. */
  customerId: string
  /** Increments on every customer selection so pagination starts over. */
  customerRevision: number
  children: ReactNode
}

export function OrdersViewProvider({
  workspace,
  dataset,
  customerId,
  customerRevision,
  children,
}: OrdersViewProviderProps) {
  const [search, setSearchState] = useState("")
  const [days, setDaysState] = useState<DayFilter>(workspace.config.defaultDays)
  const [channel, setChannelState] = useState<OrderChannel>("all")
  const [sort, setSortState] = useState<OrderSort>("date")
  const [pageState, setPageState] = useState({
    revision: customerRevision,
    page: 1,
  })
  const [daysSource, setDaysSource] = useState(workspace.config.defaultDays)

  // The saved default can change after an AI draft is saved; adjust the filter
  // during render instead of syncing it with an effect.
  if (daysSource !== workspace.config.defaultDays) {
    setDaysSource(workspace.config.defaultDays)
    setDaysState(workspace.config.defaultDays)
  }

  // A customer selection invalidates the stored page during render instead of
  // synchronising it with an effect.
  const page = pageState.revision === customerRevision ? pageState.page : 1

  const setPage = (update: number | ((current: number) => number)) => {
    setPageState((current) => {
      const base = current.revision === customerRevision ? current.page : 1
      const next = typeof update === "function" ? update(base) : update
      if (current.revision === customerRevision && current.page === next) return current
      return { revision: customerRevision, page: next }
    })
  }

  const setSearch = (value: string) => {
    setSearchState(value)
    setPage(1)
  }

  const setDays = (value: DayFilter) => {
    setDaysState(value)
    setPage(1)
  }

  const setChannel = (value: OrderChannel) => {
    setChannelState(value)
    setPage(1)
  }

  const resetFilters = () => {
    setSearchState("")
    setDaysState("all")
    setChannelState("all")
    setSortState("date")
    setPage(1)
  }

  const { filtered, totalAmount, pendingCount } = selectOrders(dataset.orders, {
    customerId,
    search,
    days,
    channel,
    sort,
  })
  const { paged, totalPages, currentPage } = paginateOrders(filtered, page)

  const table = {
    workspace,
    policy: dataset.policy,
    orders: dataset.orders,
    access: dataset.access.orders,
    canExport: dataset.canExport,
    showCost: isOrderCostVisible(workspace, dataset),
    currentPage,
    totalPages,
    paged,
    filtered,
    setPage,
    resetFilters,
  }
  const filters = { available: dataset.access.orders.ok, search, days, channel, sort, setSearch, setDays, setChannel, setSort: setSortState }
  const summary = { count: filtered.length, totalAmount, pendingCount }

  return (
    <OrdersTableContext.Provider value={table}>
      <OrdersFiltersContext.Provider value={filters}>
        <OrdersSummaryContext.Provider value={summary}>{children}</OrdersSummaryContext.Provider>
      </OrdersFiltersContext.Provider>
    </OrdersTableContext.Provider>
  )
}
