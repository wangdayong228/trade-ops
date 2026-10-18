import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { integrationTestFiles } from './config.js';

const files = integrationTestFiles();
for (const file of files) {
  if (!existsSync(file)) throw new Error(`offline integration file check failed: expected ${file}; actual missing`);
}
const result = spawnSync(process.execPath, ['--test', ...files], { stdio: 'inherit', env: process.env });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
