import { defineConfig } from 'vitest/config';

// The VS Code extension has its own tests (node --test) in vscode-extension/.
export default defineConfig({
  test: { include: ['test/**/*.test.ts'] },
});
