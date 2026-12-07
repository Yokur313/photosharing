import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Readable } from 'node:stream';
import { streamZip } from '../src/lib/zipStream.js';

/** Fake S3 client: every GetObject returns a body of `size` bytes produced in small chunks. */
function fakeS3({ size = 2 * 1024 * 1024, missing = new Set() } = {}) {
  const state = { opened: 0, open: 0, maxOpen: 0, destroyed: 0, ended: 0, calls: [] };
  return {
    state,
    async send(cmd) {
      const key = cmd.input.Key;
      state.calls.push(key);
      if (missing.has(key)) throw Object.assign(new Error('nope'), { name: 'NoSuchKey' });
      let sent = 0;
      const body = new Readable({
        read() {
          if (sent >= size) return this.push(null);
          const n = Math.min(64 * 1024, size - sent);
          sent += n;
          setImmediate(() => this.push(Buffer.alloc(n, 7)));
        },
      });
      state.opened++;
      state.open++;
      state.maxOpen = Math.max(state.maxOpen, state.open);
      let closed = false;
      const settle = (kind) => {
        if (closed) return;
        closed = true;
        state.open--;
        state[kind]++;
      };
      body.on('end', () => settle('ended'));
      body.on('close', () => settle(body.readableEnded ? 'ended' : 'destroyed'));
      return { Body: body, LastModified: new Date('2026-01-01T00:00:00Z') };
    },
  };
}

function serve(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

const quiet = { warn() {}, error() {} };
const entries = (n) => Array.from({ length: n }, (_, i) => ({ key: `f/${i}.jpg`, name: `${i}.jpg` }));

test('a full ZIP opens one bucket response at a time and ends every one', async () => {
  const s3 = fakeS3({ size: 300 * 1024 });
  let result;
  const server = await serve(async (req, res) => {
    result = await streamZip({ res, s3, bucket: 'b', entries: entries(8), filename: 'Été 2026.zip', log: quiet });
  });
  const { port } = server.address();
  const resp = await fetch(`http://127.0.0.1:${port}/`);
  assert.equal(resp.headers.get('content-type'), 'application/zip');
  assert.match(resp.headers.get('content-disposition'), /filename\*=UTF-8''%C3%89t%C3%A9%202026\.zip/);
  const buf = Buffer.from(await resp.arrayBuffer());
  server.close();

  assert.equal(s3.state.maxOpen, 1);
  assert.equal(s3.state.opened, 8);
  assert.equal(s3.state.open, 0);
  assert.equal(result.aborted, false);
  // stored entries: payload plus headers, and the end-of-central-directory record is present
  assert.ok(buf.length > 8 * 300 * 1024);
  assert.ok(buf.includes(Buffer.from([0x50, 0x4b, 0x05, 0x06])));
  assert.ok(buf.includes(Buffer.from('7.jpg')));
});

test('when the client disconnects, the open bucket response is destroyed and nothing more is fetched', async () => {
  const s3 = fakeS3({ size: 4 * 1024 * 1024 });
  let finished;
  const done = new Promise((r) => (finished = r));
  const server = await serve(async (req, res) => {
    finished(await streamZip({ res, s3, bucket: 'b', entries: entries(50), filename: 'big.zip', log: quiet }));
  });
  const { port } = server.address();

  await new Promise((resolve, reject) => {
    const req = http.get(`http://127.0.0.1:${port}/`, (res) => {
      let got = 0;
      res.on('data', (c) => {
        got += c.length;
        if (got > 5 * 1024 * 1024) {
          req.destroy();
          resolve();
        }
      });
    });
    req.on('error', () => {});
    req.on('close', resolve);
    setTimeout(() => reject(new Error('client never received data')), 10_000).unref();
  });

  const result = await Promise.race([
    done,
    new Promise((_, rej) => setTimeout(() => rej(new Error('streamZip did not stop after disconnect')), 5000).unref()),
  ]);
  server.close();

  assert.equal(result.aborted, true);
  assert.equal(s3.state.open, 0, 'every bucket response must be closed');
  assert.ok(s3.state.destroyed >= 1);
  assert.ok(s3.state.opened < 50, `fetched ${s3.state.opened} of 50 files after the client left`);
  assert.equal(s3.state.maxOpen, 1);
});

test('missing objects are skipped instead of failing the whole ZIP', async () => {
  const s3 = fakeS3({ size: 10 * 1024, missing: new Set(['f/1.jpg']) });
  let result;
  const server = await serve(async (req, res) => {
    result = await streamZip({ res, s3, bucket: 'b', entries: entries(3), filename: 'x.zip', log: quiet });
  });
  const { port } = server.address();
  const buf = Buffer.from(await (await fetch(`http://127.0.0.1:${port}/`)).arrayBuffer());
  server.close();
  assert.equal(result.skipped, 1);
  assert.ok(buf.includes(Buffer.from('2.jpg')));
  assert.ok(!buf.includes(Buffer.from('1.jpg')));
});
