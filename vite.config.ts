import react, { reactCompilerPreset } from "@vitejs/plugin-react";
import babel from "@rolldown/plugin-babel";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { transformWorkerPolicy } from "./shared/transform-csp.js";

const engineAsset = createRequire(import.meta.url).resolve("@jitl/quickjs-wasmfile-release-sync/wasm");

// https://vite.dev/config/
export default defineConfig({
  define: {
    __SHURIVA_ENGINE_HASH__: JSON.stringify(createHash("sha256").update(readFileSync(engineAsset)).digest("hex")),
  },
  // Worker-only imports are invisible to the initial dependency scan. Discovering
  // them mid-trial would cause Vite to reload the editor and discard the preview.
  optimizeDeps: { include: ["acorn", "quickjs-emscripten-core", "@jitl/quickjs-wasmfile-release-sync"] },
  // Cache the React runtime independently of the shell and lazy workspace renderers.
  build: {
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [{ name: "react-runtime", test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/ }],
        },
      },
    },
  },
  server: {
    // Keep the browser-facing Host for the API's Origin check on write requests.
    proxy: { "/api": { target: "http://127.0.0.1:3000", changeOrigin: false } },
    fs: {
      // Vite replaces its default deny list when one is supplied.
      deny: [
        ".env", ".env.*", "*.{crt,pem,key,p12,pfx,cer,der}", ".npmrc", ".yarnrc.yml", "**/.git/**",
        "**/.shuriva/**", "**/{.backup,backups,dumps,file-sources,api-cache}/**",
        "*.{db,sqlite,sqlite3,bolt,bbolt,dump,bak}", "*.{db,sqlite,sqlite3}-*", "*.sql.{gz,zip,zst}",
      ],
    },
  },
  plugins: [
    {
      name: "component-worker-csp",
      configureServer(server) {
        server.middlewares.use((req, res, next) => {
          if (req.url?.split("?")[0].endsWith("/sandbox-worker.ts")) res.setHeader("Content-Security-Policy", transformWorkerPolicy);
          next();
        });
      },
    },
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
