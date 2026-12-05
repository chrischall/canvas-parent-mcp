// The built artifacts boot and answer tools/list: the npm bin with its
// node_modules, and dist/bundle.js (the .mcpb entry) alone beside a
// {"type":"module"} package.json, with no node_modules — the only test that
// catches an eager import of an externalized dependency. Credentials are
// blanked: an unconfigured server must still boot (deferred config error) and
// serve the healthcheck that explains why.
import { join } from 'node:path';
import { defineServerBootSuite } from '@chrischall/mcp-utils/test';

defineServerBootSuite({
  root: join(import.meta.dirname, '..'),
  minTools: 1,
  mustInclude: ['canvas_healthcheck'],
  blankEnv: [
    'CANVAS_BASE_URL', 'CANVAS_TOKEN', 'CANVAS_USERNAME', 'CANVAS_PASSWORD',
    'CANVAS_CLIENT_ID', 'CANVAS_CLIENT_SECRET', 'CANVAS_REFRESH_TOKEN',
  ],
  env: { CANVAS_DISABLE_FETCHPROXY: '1', CANVAS_SESSION_CACHE: 'false' },
});
