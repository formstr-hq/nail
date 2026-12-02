import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    environment: "node",
    // DB suites migrate and truncate one shared test database; parallel files
    // would reset each other's state mid-test.
    fileParallelism: false,
  },
});
