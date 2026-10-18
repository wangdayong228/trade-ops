import { fork, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { resolveDemoRuntimeEnvironment } from '../config/exchange-environment.js';
import { loadRuntimeConfig } from '../main.js';
import { check } from './config.js';

export interface ExitFact { code: number | null; signal: NodeJS.Signals | null }
export async function assertPortAvailable(port: number): Promise<void> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', () => server.close(error => error ? reject(error) : resolve())); });
}
export class DemoProcess {
  private child: ChildProcess | undefined;
  private exited: Promise<ExitFact> | undefined;
  private nextId = 0;
  private generation = 0;
  private pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  lastExit: ExitFact | undefined;
  constructor(private readonly options: { env: NodeJS.ProcessEnv; runDirectory: string; port: number; timeoutMs: number; entry?: URL }) {}
  async start(): Promise<void> {
    const generation = ++this.generation;
    check(this.child === undefined, 'test process start', 'previous process exited', 'still active');
    const env = resolveDemoRuntimeEnvironment({ ...this.options.env, TRADING_DATABASE_PATH: join(this.options.runDirectory, 'demo.sqlite'), PORT: String(this.options.port), HOST: '127.0.0.1', TRADING_POSITION_RISK_ENABLED: 'false' });
    loadRuntimeConfig(env); // Validate every credential field before fork or client construction.
    await assertPortAvailable(this.options.port);
    check(generation === this.generation, 'test process startup admission', 'no intervening stop', 'superseded');
    const child = fork(this.options.entry ?? new URL('./child.js', import.meta.url), [this.options.runDirectory, String(this.options.port)], { env, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    this.child = child; this.lastExit = undefined;
    let readyResolve!: () => void, readyReject!: (error: Error) => void;
    const ready = new Promise<void>((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
    this.exited = new Promise(resolve => {
      child.once('exit', (code, signal) => {
        const fact = { code, signal }; this.lastExit = fact; this.child = undefined;
        const error = new Error(`test process exit: expected live process; actual code=${code}, signal=${signal}`);
        readyReject(error); for (const waiter of this.pending.values()) waiter.reject(error); this.pending.clear(); resolve(fact);
      });
    });
    child.once('error', readyReject);
    child.on('message', (message: unknown) => {
      if (message === null || typeof message !== 'object') return;
      const reply = message as { type?: string; id?: number; value?: unknown; error?: string };
      if (reply.type === 'ready') readyResolve();
      else if (reply.type === 'fatal') readyReject(new Error(reply.error ?? 'test process startup: missing failure evidence'));
      else if (reply.type === 'reply' && reply.id !== undefined) {
        const waiter = this.pending.get(reply.id); this.pending.delete(reply.id);
        if (reply.error !== undefined) waiter?.reject(new Error(reply.error)); else waiter?.resolve(reply.value);
      }
    });
    try { await this.withTimeout(ready, 'startup'); }
    catch (error) { await this.stop(); throw error; }
  }
  async rpc<T = unknown>(operation: string, params: unknown): Promise<T> {
    const child = this.child;
    check(child?.connected, 'test process IPC', 'connected live child', 'disconnected');
    const id = ++this.nextId;
    const promise = new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      child.send({ id, operation, params }, error => { if (error) { this.pending.delete(id); reject(error); } });
    });
    try { return await this.withTimeout(promise, `IPC ${operation}`) as T; }
    finally { this.pending.delete(id); }
  }
  async stop(): Promise<ExitFact> {
    this.generation++;
    if (!this.child) return this.lastExit ?? { code: null, signal: null };
    const child = this.child;
    // Disconnect is a fail-closed stop request and remains effective when an RPC is stuck.
    if (child.connected) child.disconnect();
    try { return await this.withTimeout(this.exited!, 'shutdown'); }
    catch {
      child.kill('SIGKILL');
      return await this.withTimeout(this.exited!, 'SIGKILL exit evidence');
    }
  }
  async disconnect(): Promise<ExitFact> { return this.stop(); }
  async restart(): Promise<ExitFact> {
    const stopping = this.stop(), generation = this.generation;
    const exit = await stopping;
    check(generation === this.generation, 'test process restart admission', 'no intervening external stop', 'superseded');
    check(exit.code === 0 && exit.signal === null, 'restart previous exit', 'normal exit 0', JSON.stringify(exit));
    await this.start(); return exit;
  }
  private async withTimeout<T>(promise: Promise<T>, phase: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try { return await Promise.race([promise, new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error(`test process ${phase} timeout: expected completion within ${this.options.timeoutMs}ms; actual deadline exceeded`)), this.options.timeoutMs); })]); }
    finally { clearTimeout(timer); }
  }
}
