import { createBrowserRouter, Navigate } from "react-router"
import { CommunityApp } from "./community/community-app"

export const router = createBrowserRouter([
    { path: "/", element: <Navigate to="/community" replace /> },
    { path: "/community", element: <CommunityApp /> },
    {
        lazy: { Component: async () => (await import("./layout/app-shell")).AppShell },
        hydrateFallbackElement: <p role="status" className="p-8 text-sm text-muted-foreground">正在加载页面…</p>,
        children: [
            { path: "create", lazy: { Component: async () => (await import("./pages/create-page")).CreatePage } },
            { path: "workspaces", lazy: { Component: async () => (await import("./pages/workspaces-page")).WorkspacesPage } },
            { path: "workspaces/:workspaceId", lazy: { Component: async () => (await import("./pages/workspace-page")).WorkspacePage } },
            { path: "editor/:workspaceId?", lazy: { Component: async () => (await import("./pages/editor-page")).EditorPage } },
            { path: "datasources", lazy: { Component: async () => (await import("./pages/datasources-page")).DatasourcesPage } },
            { path: "permissions", lazy: { Component: async () => (await import("./pages/permissions-page")).PermissionsPage } },
            { path: "settings", lazy: { Component: async () => (await import("./pages/settings-page")).SettingsPage } },
            { path: "*", lazy: { Component: async () => (await import("./pages/not-found-page")).NotFoundPage } },
        ],
    },
])
