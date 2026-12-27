import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
if (!fs.existsSync(path.join(root, 'dist', 'cli.js')) || !fs.existsSync(path.join(root, 'dist', 'daemon.js'))) {
  console.error('dist/cli.js or dist/daemon.js missing — run "npm run build" first.');
  process.exit(1);
}
const result = spawnSync(
  process.execPath,
  ['--disable-warning=MODULE_TYPELESS_PACKAGE_JSON', '--test', 'tests/core.test.ts'],
  { cwd: root, stdio: 'inherit' },
);
process.exit(result.status ?? 1);
