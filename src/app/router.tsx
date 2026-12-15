import { createBrowserRouter, Navigate } from "react-router"
import { CommunityApp } from "./community/community-app"

export const router = createBrowserRouter([
    { path: "/community", element: <CommunityApp /> },
    { path: "*", element: <Navigate to="/community" replace /> },
])
