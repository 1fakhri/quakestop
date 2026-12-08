import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL(".", import.meta.url));

export default defineConfig({
  test: {
    projects: [
      { test: { name: "bridge", environment: "node", include: ["bridge/**/*.test.ts", "test/**/*.test.ts"] } },
      {
        plugins: [react()],
        resolve: { alias: { "@": root } },
        test: { name: "ui", environment: "jsdom", include: ["components/**/*.test.tsx", "lib/**/*.test.ts"], setupFiles: ["./test/setup.ts"] },
      },
    ],
  },
});
