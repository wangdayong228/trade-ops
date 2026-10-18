import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { integrationTestFiles, integrationExitCode } from './config.js';

const files = integrationTestFiles();
for (const file of files) {
  if (!existsSync(file)) throw new Error(`offline integration file check failed: expected ${file}; actual missing`);
}
const result = spawnSync(process.execPath, ['--test', ...files], { env: process.env, encoding: 'utf8', timeout: 180000, maxBuffer: 32 * 1024 * 1024 });
process.stdout.write(result.stdout ?? ''); process.stderr.write(result.stderr ?? '');
if (result.error) throw result.error;
process.exitCode = integrationExitCode(result.stdout, result.status);
