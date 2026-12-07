import test from 'node:test';
import assert from 'node:assert/strict';
import {
  resilientFileStream, urlRefresher, fetchManifest, rateMeter, etaSeconds, runPool, pickMethod, safeZipPath,
  planZipParts,
} from '../public/download-core.js';
import { planParts } from '../src/lib/zipParts.js';

const noWait = async () => {};

function makeData(n) {
  const d = new Uint8Array(n);
  for (let i = 0; i < n; i++) d[i] = (i * 7 + 3) & 255;
  return d;
}

// A body stream that emits `chunks`, then errors (if `error`) or closes.
function body(chunks, error) {
  let i = 0;
  return new ReadableStream({
    pull(c) {
      if (i < chunks.length) c.enqueue(chunks[i++]);
      else if (error) c.error(new Error('network down'));
      else c.close();
    },
  });
}

function split(bytes, size) {
  const out = [];
  for (let i = 0; i < bytes.length; i += size) out.push(bytes.subarray(i, Math.min(bytes.length, i + size)));
  return out;
}

async function drain(stream) {
  const parts = [];
  const r = stream.getReader();
  for (;;) {
    const { done, value } = await r.read();
    if (done) break;
    parts.push(value);
  }
  return Buffer.concat(parts);
}

function rangeStart(init) {
  const h = init && init.headers && init.headers.Range;
  const m = h && /^bytes=(\d+)-$/.exec(h);
  return m ? Number(m[1]) : 0;
}

function recorder(handler) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init });
    return handler(url, init, calls.length - 1);
  };
  fn.calls = calls;
  return fn;
}

const file = (data, extra = {}) => ({ key: 'k', path: 'a/b.bin', size: data.length, url: 'https://u/1', ...extra });

test('resilientFileStream: plain success, one fetch, no Range', async () => {
  const data = makeData(1000);
  const f = recorder(() => new Response(body(split(data, 300)), { status: 200 }));
  let counted = 0;
  const out = await drain(resilientFileStream(file(data), { fetchImpl: f, wait: noWait, onBytes: (n) => (counted += n) }));
  assert.deepEqual(out, Buffer.from(data));
  assert.equal(counted, 1000);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].init.headers.Range, undefined);
});

test('resilientFileStream: mid-body drop resumes with Range, no double counting', async () => {
  const data = makeData(1000);
  const f = recorder((url, init, n) => {
    if (n === 0) return new Response(body([data.subarray(0, 400)], true), { status: 200 });
    return new Response(body(split(data.subarray(rangeStart(init)), 250)), { status: 206 });
  });
  let counted = 0;
  const out = await drain(resilientFileStream(file(data), { fetchImpl: f, wait: noWait, onBytes: (n) => (counted += n) }));
  assert.deepEqual(out, Buffer.from(data));
  assert.equal(counted, 1000);
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[1].init.headers.Range, 'bytes=400-');
});

test('resilientFileStream: server ignoring Range (200 full body) is skipped past delivered prefix', async () => {
  const data = makeData(1000);
  const f = recorder((url, init, n) => {
    if (n === 0) return new Response(body([data.subarray(0, 350)], true), { status: 200 });
    return new Response(body(split(data, 120)), { status: 200 });
  });
  let counted = 0;
  const out = await drain(resilientFileStream(file(data), { fetchImpl: f, wait: noWait, onBytes: (n) => (counted += n) }));
  assert.deepEqual(out, Buffer.from(data));
  assert.equal(counted, 1000);
  assert.equal(f.calls[1].init.headers.Range, 'bytes=350-');
});

test('resilientFileStream: body ending early without error re-requests the rest', async () => {
  const data = makeData(900);
  const f = recorder((url, init, n) => {
    if (n === 0) return new Response(body([data.subarray(0, 500)]), { status: 200 });
    return new Response(body([data.subarray(rangeStart(init))]), { status: 206 });
  });
  const out = await drain(resilientFileStream(file(data), { fetchImpl: f, wait: noWait }));
  assert.deepEqual(out, Buffer.from(data));
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[1].init.headers.Range, 'bytes=500-');
});

test('resilientFileStream: 403 triggers refreshUrl and the new URL is used', async () => {
  const data = makeData(100);
  const f = recorder((url) =>
    url === 'https://u/1' ? new Response('denied', { status: 403 }) : new Response(body([data]), { status: 200 })
  );
  const keys = [];
  const refreshUrl = async (k) => {
    keys.push(k);
    return 'https://u/fresh';
  };
  const out = await drain(resilientFileStream(file(data), { fetchImpl: f, wait: noWait, refreshUrl }));
  assert.deepEqual(out, Buffer.from(data));
  assert.deepEqual(keys, ['k']);
  assert.deepEqual(f.calls.map((c) => c.url), ['https://u/1', 'https://u/fresh']);
});

test('resilientFileStream: 404 is fatal, no retry', async () => {
  const data = makeData(100);
  const f = recorder(() => new Response('', { status: 404 }));
  await assert.rejects(drain(resilientFileStream(file(data), { fetchImpl: f, wait: noWait })), (e) => e.fatal === true);
  assert.equal(f.calls.length, 1);
});

test('resilientFileStream: failures are consecutive, progress resets the budget', async () => {
  const data = makeData(1000);
  let drops = 0;
  const f = recorder((url, init) => {
    const start = rangeStart(init);
    if (start >= data.length) return new Response('', { status: 416 });
    drops++;
    return new Response(body([data.subarray(start, start + 100)], true), { status: start ? 206 : 200 });
  });
  let counted = 0;
  const out = await drain(
    resilientFileStream(file(data), { fetchImpl: f, wait: noWait, maxAttempts: 6, onBytes: (n) => (counted += n) })
  );
  assert.deepEqual(out, Buffer.from(data));
  assert.equal(counted, 1000);
  assert.ok(drops >= 10);
});

test('resilientFileStream: consecutive network errors without progress reject', async () => {
  const data = makeData(100);
  const f = recorder(() => {
    throw new TypeError('Failed to fetch');
  });
  await assert.rejects(drain(resilientFileStream(file(data), { fetchImpl: f, wait: noWait, maxAttempts: 6 })), /failed after 6 attempts/);
  assert.equal(f.calls.length, 6);
});

test('resilientFileStream: abort rejects with AbortError', async () => {
  const data = makeData(1000);
  const ac = new AbortController();
  const f = recorder((url, init) => {
    if (init.signal.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    return new Response(body([data.subarray(0, 100)], true), { status: 200 });
  });
  const s = resilientFileStream(file(data), { fetchImpl: f, wait: noWait, signal: ac.signal, onBytes: () => ac.abort() });
  await assert.rejects(drain(s), (e) => e.name === 'AbortError');
});

test('resilientFileStream: already-aborted signal rejects', async () => {
  const ac = new AbortController();
  ac.abort();
  const f = recorder(() => new Response('', { status: 200 }));
  await assert.rejects(drain(resilientFileStream(file(makeData(10)), { fetchImpl: f, wait: noWait, signal: ac.signal })), (e) => e.name === 'AbortError');
  assert.equal(f.calls.length, 0);
});

test('fetchManifest: 403 -> password_required, non-ok -> error, ok -> JSON', async () => {
  await assert.rejects(fetchManifest('s', async () => new Response('', { status: 403 })), (e) => e.code === 'password_required');
  await assert.rejects(fetchManifest('s', async () => new Response('', { status: 500 })), (e) => /HTTP 500/.test(e.message) && !e.code);
  const urls = [];
  const m = await fetchManifest('a b', async (u) => {
    urls.push(u);
    return Response.json({ name: 'x', files: [] });
  });
  assert.deepEqual(m, { name: 'x', files: [] });
  assert.equal(urls[0], '/s/a%20b/manifest');
});

test('urlRefresher: concurrent calls share one manifest fetch and return the key url', async () => {
  let n = 0;
  const f = async () => {
    n++;
    await new Promise((r) => setTimeout(r, 10));
    return Response.json({ files: [{ key: 'a', url: 'ua' }, { key: 'b', url: 'ub' }] });
  };
  const refresh = urlRefresher('s', f, 30000);
  const [a, b, c] = await Promise.all([refresh('a'), refresh('b'), refresh('zzz')]);
  assert.equal(n, 1);
  assert.equal(a, 'ua');
  assert.equal(b, 'ub');
  assert.equal(c, null);
});

test('urlRefresher: respects the minimum gap', async () => {
  let n = 0;
  const f = async () => {
    n++;
    return Response.json({ files: [{ key: 'a', url: 'u' + n }] });
  };
  const refresh = urlRefresher('s', f, 60000);
  assert.equal(await refresh('a'), 'u1');
  assert.equal(await refresh('a'), 'u1');
  assert.equal(n, 1);
  const nogap = urlRefresher('s', f, -1);
  await nogap('a');
  await nogap('a');
  assert.equal(n, 3);
});

test('rateMeter with injected clock', () => {
  let t = 0;
  const m = rateMeter(1000, () => t);
  assert.equal(m.rate(), 0);
  t = 0;
  m.add(100);
  assert.equal(m.rate(), 0); // one sample
  t = 500;
  m.add(100);
  assert.equal(m.rate(), 200); // 100 bytes in 500 ms
  assert.equal(m.total, 200);
  t = 5000;
  m.add(1000);
  // old samples fall out of the window, two newest remain
  assert.ok(m.rate() > 0);
  assert.equal(m.total, 1200);
  t = 5000;
  m.add(10);
  assert.equal(m.rate(), 0); // same timestamp -> no division by zero
});

test('etaSeconds edge cases', () => {
  assert.equal(etaSeconds(0, 100, 0), null);
  assert.equal(etaSeconds(0, 100, -5), null);
  assert.equal(etaSeconds(0, 0, 10), null);
  assert.equal(etaSeconds(0, 100, NaN), null);
  assert.equal(etaSeconds(50, 100, 10), 5);
  assert.equal(etaSeconds(150, 100, 10), 0);
});

test('runPool: respects concurrency, collects failures', async () => {
  let active = 0;
  let max = 0;
  const items = Array.from({ length: 20 }, (_, i) => i);
  const failures = await runPool(items, 4, async (x) => {
    active++;
    max = Math.max(max, active);
    await new Promise((r) => setTimeout(r, 2));
    active--;
    if (x % 5 === 0) throw new Error('boom' + x);
  });
  assert.equal(max, 4);
  assert.deepEqual(failures.map((f) => f.item), [0, 5, 10, 15]);
  assert.equal(failures[0].error.message, 'boom0');
});

test('runPool: abort stops starting new items', async () => {
  const ac = new AbortController();
  const started = [];
  await runPool([1, 2, 3, 4, 5, 6], 1, async (x) => {
    started.push(x);
    if (x === 2) ac.abort();
  }, ac.signal);
  assert.deepEqual(started, [1, 2]);
});

test('runPool: AbortError from worker is not a failure; empty list ok', async () => {
  const failures = await runPool([1, 2], 2, async () => {
    throw Object.assign(new Error('x'), { name: 'AbortError' });
  });
  assert.deepEqual(failures, []);
  assert.deepEqual(await runPool([], 3, async () => {}), []);
});

test('pickMethod', () => {
  const iphone = { navigator: { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)' }, showSaveFilePicker() {} };
  assert.equal(pickMethod(iphone), 'photos');
  const ipad = { navigator: { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', maxTouchPoints: 5 } };
  assert.equal(pickMethod(ipad), 'photos');
  const mac = { navigator: { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', maxTouchPoints: 0 }, showSaveFilePicker() {} };
  assert.equal(pickMethod(mac), 'save-picker');
  assert.equal(pickMethod({ navigator: { userAgent: 'x', serviceWorker: {} }, ReadableStream }), 'service-worker');
  assert.equal(pickMethod({ navigator: { userAgent: 'x', serviceWorker: {} }, ReadableStream, isSecureContext: false }), 'server-parts');
  assert.equal(pickMethod({ navigator: { userAgent: 'x' } }), 'server-parts');
  assert.equal(pickMethod({}), 'server-parts');
});

test('safeZipPath', () => {
  assert.equal(safeZipPath('../../etc/passwd'), 'etc/passwd');
  assert.equal(safeZipPath('./a//b/./c'), 'a/b/c');
  assert.equal(safeZipPath('/a/b/'), 'a/b');
  assert.equal(safeZipPath('a<b>c:d"e\\f|g?h*i.jpg'), 'a_b_c_d_e_f_g_h_i.jpg');
  assert.equal(safeZipPath('a\u0000b\u001fc'), 'a_b_c');
  assert.equal(safeZipPath('Trip 2024/Day 1/IMG_1.jpg'), 'Trip 2024/Day 1/IMG_1.jpg');
  assert.equal(safeZipPath('..'), '');
});

test('planZipParts matches server planParts on random inputs', () => {
  let s = 12345;
  const rnd = () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const key = (parts) => JSON.stringify(parts.map((p) => p.map((f) => f.id)));
  for (let c = 0; c < 200; c++) {
    const n = Math.floor(rnd() * 40);
    const files = Array.from({ length: n }, (_, i) => {
      const r = rnd();
      const size = r < 0.1 ? undefined : r < 0.15 ? '123' : r < 0.2 ? 0 : Math.floor(rnd() * 500);
      return { id: i, size };
    });
    const max = Math.floor(rnd() * 800) + 1;
    assert.equal(key(planZipParts(files, max)), key(planParts(files, max)), 'case ' + c);
  }
});
