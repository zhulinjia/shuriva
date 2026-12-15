import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { useEffect } from "react"
import { watchSessionChanges } from "@/app/community/auth/session-query"
import { RouterProvider } from "react-router"
import { router } from "@/app/router"
import { Toaster } from "@/components/ui/sonner"
import { TooltipProvider } from "@/components/ui/tooltip"

const queryClient = new QueryClient({
  defaultOptions: {
    mutations: { networkMode: "always" },
    queries: {
      networkMode: "always",
      staleTime: 60_000,
      retry: 1,
      refetchOnWindowFocus: false,
    },
  },
})

export default function App() {
  useEffect(() => watchSessionChanges(queryClient), [])
  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider delay={200}>
        <RouterProvider router={router} />
        <Toaster theme="light" position="top-right" closeButton />
      </TooltipProvider>
    </QueryClientProvider>
  )
}
