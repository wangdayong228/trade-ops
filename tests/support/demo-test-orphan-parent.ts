import { DemoProcess } from '../../src/demo-test/process.js';
import { SYNTHETIC_DEMO_ENV } from './demo-environment.js';
const child = new DemoProcess({ env: SYNTHETIC_DEMO_ENV, runDirectory: process.argv[2]!, port: Number(process.argv[3]), timeoutMs: 5000, entry: new URL('./demo-test-child.js', import.meta.url) });
await child.start();
process.send!({ ready: true });
// Deliberately exit without stop(): the application must react to IPC disconnect.
process.exit(0);
