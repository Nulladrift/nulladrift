import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    exclude: ["node_modules/**"],
    environment: "node",
    // No test may reach osv.dev; see the file.
    setupFiles: ["test/no-osv.setup.ts"],
  },
});
