import { defineConfig, type Plugin } from "vite";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import tailwindcss from "@tailwindcss/vite";
import { fileURLToPath, URL } from "node:url";
import { getBuildInfo } from "../../scripts/build-info.mjs";

const buildInfo = getBuildInfo(
  fileURLToPath(new URL("../..", import.meta.url)),
);

function emitBuildVersion(): Plugin {
  return {
    name: "emit-build-version",
    generateBundle() {
      this.emitFile({
        type: "asset",
        fileName: "version.json",
        source: `${JSON.stringify({ builtAt: buildInfo.builtAt })}\n`,
      });
    },
  };
}

export default defineConfig({
  plugins: [tailwindcss(), svelte(), emitBuildVersion()],
  define: {
    __BUILD_INFO__: JSON.stringify(buildInfo),
  },
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  server: {
    proxy: {
      "/api": "http://localhost:8787",
      "/mcp": "http://localhost:8787",
    },
  },
  build: {
    target: ["es2022", "chrome111", "firefox128", "safari16.4"],
  },
});
