import { useQuery } from "@tanstack/react-query"
import { actionHistory } from "@/services/api/api-actions"

export function useApiRecords(workspaceId?: string) {
    return useQuery({
        queryKey: ["api-action-history", workspaceId],
        queryFn: ({ signal }) => actionHistory(workspaceId!, signal),
        enabled: !!workspaceId, retry: false, gcTime: 0, refetchOnMount: "always",
    })
}
