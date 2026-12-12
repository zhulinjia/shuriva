import { useMutation, useQuery, type MutationFunctionContext, type QueryClient } from "@tanstack/react-query"
import {
  addDatasource,
  deleteDatasource,
  deleteWorkspace,
  duplicateWorkspace,
  getWorkspaceScreen,
  listDatasources,
  listPermissionPolicies,
  listWorkspaces,
  renameWorkspace,
  resetDemoData,
  savePermissionPolicy,
  saveWorkspace,
  setDatasourceStatus,
  updateDatasource,
} from "@/services/mock"
import type {
  DatasourceInput,
  DatasourceStatus,
  PreviewRole,
  RoleId,
} from "@/services/mock"

export const workspacesQueryKey = ["mock", "workspaces"] as const
export const datasourcesQueryKey = ["mock", "datasources"] as const
export const policiesQueryKey = ["mock", "policies"] as const
const screensKey = ["mock", "workspace"] as const

export function useWorkspaces() {
  return useQuery({
    queryKey: workspacesQueryKey,
    queryFn: listWorkspaces,
    staleTime: 30_000,
  })
}

export function useDatasources() {
  return useQuery({
    queryKey: datasourcesQueryKey,
    queryFn: listDatasources,
    staleTime: 30_000,
  })
}

export function workspaceScreenQueryKey(
  workspaceId: string | undefined,
  role: PreviewRole | undefined
) {
  return [...screensKey, workspaceId, role ?? "owner"] as const
}

export function useWorkspaceScreen(
  workspaceId: string | undefined,
  role: PreviewRole | undefined
) {
  return useQuery({
    queryKey: workspaceScreenQueryKey(workspaceId, role),
    queryFn: () => getWorkspaceScreen(workspaceId ?? "", role),
    enabled: Boolean(workspaceId),
    staleTime: 15_000,
  })
}

export function usePermissionPolicies() {
  return useQuery({
    queryKey: policiesQueryKey,
    queryFn: listPermissionPolicies,
    staleTime: 30_000,
  })
}

function invalidateWorkspace(client: QueryClient, id: string) {
  return Promise.all([
    client.invalidateQueries({ queryKey: workspacesQueryKey }),
    client.invalidateQueries({ queryKey: [...screensKey, id] }),
  ])
}

function workspaceChanged(workspace: { id: string }, _variables: unknown, _result: unknown, { client }: MutationFunctionContext) {
  return invalidateWorkspace(client, workspace.id)
}

function datasourcesChanged(_data: unknown, _variables: unknown, _result: unknown, { client }: MutationFunctionContext) {
  return Promise.all([
    client.invalidateQueries({ queryKey: datasourcesQueryKey }),
    client.invalidateQueries({ queryKey: screensKey }),
  ])
}

export function useWorkspaceActions() {
  const rename = useMutation({
    mutationFn: ({ id, title }: { id: string; title: string }) =>
      renameWorkspace(id, title),
    onSuccess: workspaceChanged,
  })
  const duplicate = useMutation({
    mutationFn: duplicateWorkspace,
    onSuccess: workspaceChanged,
  })
  const remove = useMutation({
    mutationFn: deleteWorkspace,
    onSuccess: (_, id, _result, { client }) => invalidateWorkspace(client, id),
  })
  const save = useMutation({
    mutationFn: saveWorkspace,
    onSuccess: workspaceChanged,
  })

  return { rename, duplicate, remove, save }
}

export function useDatasourceActions() {
  const setStatus = useMutation({
    mutationFn: ({
      id,
      status,
    }: {
      id: string
      status: DatasourceStatus
    }) => setDatasourceStatus(id, status),
    onSuccess: datasourcesChanged,
  })
  const add = useMutation({
    mutationFn: addDatasource,
    onSuccess: datasourcesChanged,
  })
  const update = useMutation({
    mutationFn: ({ id, input }: { id: string; input: DatasourceInput }) =>
      updateDatasource(id, input),
    onSuccess: datasourcesChanged,
  })
  const remove = useMutation({
    mutationFn: deleteDatasource,
    onSuccess: datasourcesChanged,
  })

  return { setStatus, add, update, remove }
}

export function usePolicyActions() {
  const save = useMutation({
    mutationFn: ({
      role,
      policy,
    }: {
      role: RoleId
      policy: Parameters<typeof savePermissionPolicy>[1]
    }) => savePermissionPolicy(role, policy),
    onSuccess: (_, { role }, _result, { client }) => Promise.all([
      client.invalidateQueries({ queryKey: policiesQueryKey }),
      client.invalidateQueries({ queryKey: screensKey, predicate: ({ queryKey }) => queryKey[3] === role }),
    ]),
  })

  return { save }
}

export function useResetDemoData() {
  return useMutation({
    mutationFn: resetDemoData,
    onSuccess: (_, _variables, _result, { client }) => client.invalidateQueries({ queryKey: ["mock"] }),
  })
}
