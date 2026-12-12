import { afterEach, describe, expect, it, vi } from 'vitest';
import { boxlite } from '../index';

interface RecordedCall {
  url: string;
  method: string;
  body?: any;
}

function mockApi() {
  const calls: RecordedCall[] = [];
  let checkpointPolls = 0;
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ url, method, body });
    if (url.endsWith('/v1/me')) {
      return new Response(JSON.stringify({ path_prefix: '' }), { status: 200 });
    }
    if (url.endsWith('/v1/boxes') && method === 'POST') {
      return new Response(
        JSON.stringify({ box_id: 'box-1', status: 'configured', created_at: '2026-12-12T00:00:00Z' }),
        { status: 200 },
      );
    }
    if (url.match(/\/v1\/boxes\/[^/]+\/stop$/) && method === 'POST') {
      return new Response(JSON.stringify({ box_id: 'box-1', status: 'stopped' }), { status: 200 });
    }
    if (url.endsWith('/v1/checkpoints') && method === 'POST') {
      return new Response(
        JSON.stringify({
          id: 'ckpt-1',
          name: body?.name ?? 'boxlite-1',
          source_box_id: body?.source_box_id,
          state: 'creating',
          kind: body?.kind ?? 'disk',
          created_at: '2026-12-12T00:00:00Z',
          size_bytes: 0,
        }),
        { status: 201 },
      );
    }
    if (url.match(/\/v1\/checkpoints\/[^/]+$/) && method === 'GET') {
      checkpointPolls++;
      const state = checkpointPolls === 1 ? 'creating' : 'ready';
      return new Response(
        JSON.stringify({
          id: 'ckpt-1',
          name: 'snap-1',
          source_box_id: 'box-1',
          state,
          kind: 'disk',
          created_at: '2026-12-12T00:00:00Z',
          size_bytes: 0,
        }),
        { status: 200 },
      );
    }
    if (url.match(/\/v1\/checkpoints\/[^/]+$/) && method === 'DELETE') {
      return new Response(null, { status: 204 });
    }
    if (url.endsWith('/v1/checkpoints') && method === 'GET') {
      return new Response(
        JSON.stringify({ checkpoints: [{ id: 'ckpt-1', name: 'snap-1', created_at: '2026-12-12T00:00:00Z' }] }),
        { status: 200 },
      );
    }
    if (url.endsWith('/v1/volumes') && method === 'POST') {
      return new Response(
        JSON.stringify({ id: 'vol-1', name: body?.name ?? 'vol-1', state: 'ready', created_at: '2026-12-12T00:00:00Z' }),
        { status: 201 },
      );
    }
    if (url.endsWith('/v1/volumes') && method === 'GET') {
      return new Response(JSON.stringify({ volumes: [{ id: 'vol-1', name: 'data' }] }), { status: 200 });
    }
    if (url.match(/\/v1\/volumes\/[^/]+$/) && method === 'GET') {
      return new Response(JSON.stringify({ id: 'vol-1', name: 'data', state: 'ready' }), { status: 200 });
    }
    if (url.match(/\/v1\/volumes\/[^/]+$/) && method === 'DELETE') {
      return new Response(null, { status: 204 });
    }
    return new Response('not found', { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);
  return { calls, fetchMock };
}

function posts(calls: RecordedCall[], suffix: string): RecordedCall[] {
  return calls.filter((c) => c.url.endsWith(suffix) && c.method === 'POST');
}

// Each test uses a distinct apiKey so the module-level prefix cache starts cold.
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('boxlite volume manager', () => {
  it('maps volume CRUD onto /v1/volumes', async () => {
    const { calls } = mockApi();
    const provider = boxlite({ apiKey: 'vol-key', baseUrl: 'https://api.boxlite.test' });

    const created = await provider.volume!.create({ name: 'data' });
    expect(created.id).toBe('vol-1');

    const got = await provider.volume!.get('vol-1');
    expect(got?.id).toBe('vol-1');

    const list = await provider.volume!.list();
    expect(list.map((v) => v.id)).toContain('vol-1');

    await provider.volume!.delete('vol-1');

    expect(calls.some((c) => c.url.endsWith('/v1/volumes') && c.method === 'POST' && c.body?.name === 'data')).toBe(true);
    expect(calls.some((c) => c.url.endsWith('/v1/volumes/vol-1') && c.method === 'GET')).toBe(true);
    expect(calls.some((c) => c.url.endsWith('/v1/volumes') && c.method === 'GET')).toBe(true);
    expect(calls.some((c) => c.url.endsWith('/v1/volumes/vol-1') && c.method === 'DELETE')).toBe(true);
  });
});

describe('boxlite unified volume mounts', () => {
  it('maps unified mounts to typed POST /boxes mounts and never mixes with legacy volumes', async () => {
    const { calls } = mockApi();
    const provider = boxlite({ apiKey: 'mounts-key', baseUrl: 'https://api.boxlite.test' });
    await provider.sandbox.create({ volumes: [{ volume: 'vol-1', mountPath: '/data' }] });

    const createBody = posts(calls, '/v1/boxes')[0]?.body;
    expect(createBody).toBeDefined();
    expect(createBody.mounts).toEqual([{ type: 'volume', source: 'vol-1', target: '/data' }]);
    expect(createBody.volumes).toBeUndefined();
  });
});

describe('boxlite snapshot manager (disk checkpoints)', () => {
  it('stops the box, captures a disk checkpoint, and waits until ready', async () => {
    const { calls } = mockApi();
    const provider = boxlite({ apiKey: 'snap-key', baseUrl: 'https://api.boxlite.test' });

    const snap = await provider.snapshot!.create('box-1', { name: 'snap-1' });

    expect(snap.id).toBe('ckpt-1');
    expect(snap.provider).toBe('boxlite');
    expect(calls.some((c) => c.url.endsWith('/v1/boxes/box-1/stop') && c.method === 'POST')).toBe(true);

    const checkpointBody = posts(calls, '/v1/checkpoints')[0]?.body;
    expect(checkpointBody).toEqual({ source_box_id: 'box-1', name: 'snap-1', kind: 'disk' });

    // Polled at least once past `creating` before reporting success.
    expect(calls.filter((c) => c.url.endsWith('/v1/checkpoints/ckpt-1') && c.method === 'GET').length).toBeGreaterThanOrEqual(2);
  });

  it('lists checkpoints as boxlite snapshot records', async () => {
    const { } = mockApi();
    const provider = boxlite({ apiKey: 'snap-list-key', baseUrl: 'https://api.boxlite.test' });
    const snapshots = await provider.snapshot!.list();
    expect(snapshots[0]).toMatchObject({ id: 'ckpt-1', provider: 'boxlite' });
  });

  it('deletes a checkpoint archive', async () => {
    const { calls } = mockApi();
    const provider = boxlite({ apiKey: 'snap-del-key', baseUrl: 'https://api.boxlite.test' });
    await provider.snapshot!.delete('ckpt-1');
    expect(calls.some((c) => c.url.endsWith('/v1/checkpoints/ckpt-1') && c.method === 'DELETE')).toBe(true);
  });
});

describe('boxlite boot-from-checkpoint', () => {
  it('sends checkpoint_id plus nothing but name on create', async () => {
    const { calls } = mockApi();
    const provider = boxlite({ apiKey: 'boot-key', baseUrl: 'https://api.boxlite.test' });
    await provider.sandbox.create({ snapshotId: 'ckpt-1', name: 'restored' });

    const createBody = posts(calls, '/v1/boxes')[0]?.body;
    expect(createBody).toEqual({ checkpoint_id: 'ckpt-1', name: 'restored' });
    expect(createBody.image).toBeUndefined();
    expect(createBody.cpus).toBeUndefined();
  });
});
