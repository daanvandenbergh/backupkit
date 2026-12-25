import { defineConfig } from "vitest/config";

export default defineConfig({
    test: {
        environment: "node",
        include: ["src/**/tests/**/*.test.ts"],
        // Many tests spawn real sh/rsync/ssh stand-ins; 5 s is not enough on a
        // loaded machine, and a red run on a release tag publishes nothing.
        testTimeout: 180_000,
    },
});
