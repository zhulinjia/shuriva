import react, { reactCompilerPreset } from "@vitejs/plugin-react";
import babel from "@rolldown/plugin-babel";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";
import { fileURLToPath } from "node:url";

// https://vite.dev/config/
export default defineConfig({
  server: {
    // Keep the browser-facing Host for the API's Origin check on write requests.
    proxy: { "/api": { target: "http://127.0.0.1:3000", changeOrigin: false } },
    fs: {
      // Vite replaces its default deny list when one is supplied.
      deny: [
        ".env", ".env.*", "*.{crt,pem,key,p12,pfx,cer,der}", ".npmrc", ".yarnrc.yml", "**/.git/**",
        "**/.shuriva/**", "**/{.backup,backups,dumps,file-sources}/**",
        "*.{db,sqlite,sqlite3,bolt,bbolt,dump,bak}", "*.{db,sqlite,sqlite3}-*", "*.sql.{gz,zip,zst}",
      ],
    },
  },
  plugins: [
    react(),
    babel({ presets: [reactCompilerPreset()] }),
    tailwindcss(),
  ],
  resolve: {
    alias: {
      "@shared": fileURLToPath(new URL("./shared", import.meta.url)),
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
});
