import type { LookupAddress } from 'node:dns';
import type { MessagePort, Worker } from 'node:worker_threads';
import { openH2Session, requestHttp2, type RawHttpResponse } from './http2';

type Http2 = typeof import('node:http2');

type Reply = RawHttpResponse | null;
type Send = (path: string, method: string, headers: Record<string, string>, body?: string) => Promise<Reply>;
type WireRequest = [number, string, string, Record<string, string>, string?];
type WireReply = [number, number | null, string, string, Record<string, string>, string | null];

interface WorkerInit {
  boxliteIOPool: true;
  origin: string;
  sab: SharedArrayBuffer;
  workerIndex: number;
}

interface WorkerSlot {
  worker: Worker;
  assigned: number;
  alive: boolean;
  send: Send;
}

function deadline(timeoutMs: number) {
  let resolve!: () => void;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let done = false;
  const ready = new Promise<void>(r => { resolve = r });
  const finish = () => { done = true; clearTimeout(timer); resolve(); };
  return {
    finish,
    wait: () => (done ? undefined : ((timer ??= setTimeout(finish, timeoutMs)), ready)),
  };
}

function resolveIPv4(hostname: string): Promise<LookupAddress | null> {
  const dns = process.getBuiltinModule?.('node:dns');
  const literal = hostname.startsWith('[') || process.getBuiltinModule?.('node:net')?.isIPv4(hostname);
  if (!dns || literal || typeof dns.promises.Resolver !== 'function') return Promise.resolve(null);
  // Resolve IPv4 directly with a short c-ares retry instead of blocking libuv's DNS pool.
  return new dns.promises.Resolver({ timeout: 25, tries: 2 })
    .resolve4(hostname)
    .then(addrs => (addrs[0] ? { address: addrs[0], family: 4 } : null), () => null);
}

interface Pool {
  select(): Send | undefined | Promise<Send | undefined>;
}

const pools = new Map<string, Pool>();

export function getWorkerIOPool(origin: string, size: number): Pool | undefined {
  const key = `${origin}/${size}`;
  const existing = pools.get(key);
  if (existing) return existing;
  const threads = process.getBuiltinModule?.('node:worker_threads');
  if (!threads?.isMainThread) return;

  const address = resolveIPv4(new URL(origin).hostname);
  const sab = new SharedArrayBuffer(size * 4);
  const readyFlags = new Int32Array(sab);
  const slots: WorkerSlot[] = [];
  const first = deadline(400);
  let alive = size;
  let rr = 0;

  const workerUrl = new URL('./io-worker.js', import.meta.url);
  for (let i = 0; i < size; i++) {
    const workerData: WorkerInit = { boxliteIOPool: true, origin, sab, workerIndex: i };
    let worker: Worker;
    try {
      worker = new threads.Worker(workerUrl, { workerData, execArgv: [] });
    } catch {
      for (const slot of slots) void slot.worker.terminate();
      return;
    }
    void address.then(result => worker.postMessage(result));
    const pending = new Map<number, { resolve(value: Reply): void; reject(error: Error): void }>();
    let sequence = 0;
    const slot: WorkerSlot = {
      worker,
      assigned: 0,
      alive: true,
      send: (path, method, headers, body) => new Promise((resolve, reject) => {
        const id = ++sequence;
        worker.postMessage([id, path, method, headers, body] satisfies WireRequest);
        pending.set(id, { resolve, reject });
        worker.ref();
      }),
    };
    slots.push(slot);

    worker.on('message', (message: WireReply | null) => {
      if (message === null) {
        if (slot.alive) Atomics.store(readyFlags, i, 1);
        first.finish();
        return;
      }
      const [id, status, statusText, text, headersRecord, error] = message;
      const task = pending.get(id);
      if (!task) return;
      pending.delete(id);
      idle.refresh();
      if (slot.assigned > 0) slot.assigned--;
      if (!pending.size) worker.unref();
      if (error) task.reject(new Error(error));
      else task.resolve(status === null
        ? null
        : { status, statusText: String(status), ok: status >= 200 && status < 300, text, headers: { get: (n: string) => headersRecord?.[n.toLowerCase()] ?? null }, headersRecord });
    });
    const fail = (error: Error) => {
      slot.alive = false;
      Atomics.store(readyFlags, i, 0);
      slot.assigned = 0;
      for (const task of pending.values()) task.reject(error);
      pending.clear();
    };
    worker.once('error', fail);
    worker.once('exit', () => {
      fail(new Error('BoxLite IO worker exited'));
      if (--alive === 0) first.finish();
    });
    worker.unref();
  }

  function pick(turn: number): Send | undefined {
    let best: WorkerSlot | undefined;
    for (let i = 0; i < slots.length; i++) {
      const idx = (turn + i) % slots.length;
      const slot = slots[idx];
      if (slot.alive && Atomics.load(readyFlags, idx) === 1 && (!best || slot.assigned < best.assigned)) {
        best = slot;
      }
    }
    if (!best) return undefined;
    best.assigned++;
    return best.send;
  }

  // Never retire a pool while a command is waiting for its response.
  const idle = setTimeout(() => {
    if (slots.some(slot => slot.assigned > 0)) {
      idle.refresh();
      return;
    }
    pools.delete(key);
    for (const slot of slots) void slot.worker.terminate();
  }, 30_000);
  idle.unref();

  const pool: Pool = {
    select() {
      if (alive === 0) return;
      idle.refresh();
      const turn = rr++;
      return pick(turn) ?? first.wait()?.then(() => pick(turn));
    },
  };
  pools.set(key, pool);
  return pool;
}

function runWorker(port: MessagePort, init: WorkerInit) {
  const http2 = process.getBuiltinModule?.('node:http2') as typeof import('node:http2');
  const readyFlags = new Int32Array(init.sab);
  let connected = false;

  function markReady() {
    if (connected) return;
    connected = true;
    Atomics.store(readyFlags, init.workerIndex, 1);
    port.postMessage(null);
  }

  function dial(target: LookupAddress | null) {
    let open = 0;
    let fellBack = !target;
    const openOne = (t: LookupAddress | null) => {
      open++;
      const { session } = openH2Session(http2, init.origin, t ? {
        family: t.family,
        lookup: (_h, _o, cb) => process.nextTick(cb, null, t.address, t.family),
      } : undefined);
      if (t) {
        const onErr = () => {
          if (!connected && !fellBack) { fellBack = true; openOne(null); }
        };
        session.once('error', onErr);
        session.once('connect', () => session.off('error', onErr));
      }
      session.once('connect', () => { if (session.alpnProtocol === 'h2') markReady(); });
      session.once('remoteSettings', markReady);
      session.once('close', () => { if (--open === 0 && !connected) port.close(); });
    };
    openOne(target);
    openOne(target);
  }

  port.on('message', async (message: WireRequest | LookupAddress | null) => {
    if (!Array.isArray(message)) return dial(message as LookupAddress | null);
    const [id, path, method, headers, body] = message;
    try {
      const res = await requestHttp2(http2, init.origin, path, method, headers, body);
      port.postMessage(res
        ? [id, res.status, res.statusText, res.text, res.headersRecord ?? {}, null]
        : [id, null, '', null, {}, 'h2 unsupported'],
      );
    } catch (error) {
      port.postMessage([id, null, '', null, {}, error instanceof Error ? error.message : String(error)]);
    }
  });
}

const threads = typeof process !== 'undefined' ? process.getBuiltinModule?.('node:worker_threads') : undefined;
if (threads && !threads.isMainThread && threads.parentPort && (threads.workerData as Partial<WorkerInit> | null)?.boxliteIOPool) {
  runWorker(threads.parentPort, threads.workerData as WorkerInit);
}
