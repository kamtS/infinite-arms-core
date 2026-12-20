import { defineConfig } from "vitest/config";
import path from "node:path";

export default defineConfig({
  resolve: {
    alias: {
      "@infinite-arms/shared": path.resolve(__dirname, "shared/src/index.ts")
    }
  },
  test: {
    include: ["tests/**/*.test.ts", "server/test/**/*.test.ts"],
    environment: "node"
  }
});
