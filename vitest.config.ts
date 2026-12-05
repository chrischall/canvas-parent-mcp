import { defineFleetConfig } from '@chrischall/mcp-utils/test/vitest';

export default defineFleetConfig({
  // Forces the session cache off and pins its path into a temp dir, so no
  // test can reach the developer's real ~/.canvas-parent-mcp — see tests/_setup.ts.
  setupFiles: ['./tests/_setup.ts'],
  coverage100: true,
  // The OAuth bootstrap CLI is a stdio entry point like src/index.ts.
  coverageExclude: ['src/qr-login-cli.ts'],
});
