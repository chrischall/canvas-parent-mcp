// Suite-wide guard: no test may touch the developer's real session cache.
//
// `createSessionCache` resolves its path from MCP_DATA_DIR/HOME, so any test
// building a session- or oauth-mode Account would read and write
// ~/.canvas-parent-mcp/session.json — non-hermetic, order-dependent, and able to
// leave a real file behind. That happened here, and in ofw-mcp, before this
// guard existed.
//
// Belt and braces, from the mcp-utils `/test` kit:
//   1. The cache is OFF by default and its path is pinned into a temp dir, so a
//      test that turns it ON still cannot reach $HOME.
//   2. The home tripwire asserts the OUTCOME: a client handed an injected env
//      bypasses every process.env guard and falls back to os.homedir(), which
//      no variable can redirect (that is how schoolpass-mcp wrote under $HOME).
//      A leaked dir the suite created is removed before the suite fails, so the
//      next run does not fail on this one's debris.
import { join } from 'node:path';
import { installHomeLeakGuard, isolateStateDir } from '@chrischall/mcp-utils/test';

const { realHome } = isolateStateDir({
  prefix: 'canvas-test-cache-',
  env: { CANVAS_SESSION_CACHE: 'false', CANVAS_SESSION_FILE: (dir) => join(dir, 'session.json') },
});
installHomeLeakGuard({ home: realHome, stateDirs: ['.canvas-parent-mcp'], removeCreated: true });
