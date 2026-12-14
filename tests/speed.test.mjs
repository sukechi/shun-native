/* Transfer-speed tests (v0.2.1): dynamic chunk size, 1MB bridge reads
   with prefetch, flow-control thresholds, progress throttling, receive
   batching, and ICE route classification.
   Run: node tests/speed.test.mjs */
import { createRequire } from 'node:module';
import assert from 'node:assert';
import crypto from 'node:crypto';

const require = createRequire(import.meta.url);
const P = require('../src/protocol.js');
const { TransferEngine } = require('../src/transfer.js');

function sha256hex(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }

let passed = 0;
async function check(name, fn) {
  try { await fn(); passed++; console.log('ok -', name); }
  catch (e) { console.error('FAIL -', name, e); process.exitCode = 1; }
}

await check('sendChunkSize: unknown limit falls back to 64KB', () => {
  for (const v of [undefined, null, 0, -1, NaN, 'big', {}]) {
    assert.equal(P.sendChunkSize(v), 64 * 1024, String(v));
  }
  assert.equal(P.sendChunkSize(Infinity), 256 * 1024); // explicitly unlimited
});

await check('sendChunkSize: honours the SCTP limit within 16KB..256KB', () => {
  assert.equal(P.sendChunkSize(16 * 1024), 16 * 1024);
  assert.equal(P.sendChunkSize(64 * 1024), 64 * 1024);
  assert.equal(P.sendChunkSize(256 * 1024), 256 * 1024);
  assert.equal(P.sendChunkSize(1024 * 1024), 256 * 1024); // capped
  assert.equal(P.sendChunkSize(20000.9), 20000); // floored, never above limit
  assert.equal(P.sendChunkSize(8192), 8192); // tiny limit: never exceed it
});

await check('speed constants: 1MB reads/batches, 4MB/1MB flow control, 250ms progress', () => {
  assert.equal(P.SEND_READ_BLOCK_SIZE, 1024 * 1024);
  assert.equal(P.RECV_WRITE_BATCH, 1024 * 1024);
  assert.equal(P.BUFFERED_AMOUNT_HIGH, 4 * 1024 * 1024);
  assert.equal(P.BUFFERED_AMOUNT_LOW, 1024 * 1024);
  assert.equal(P.PROGRESS_INTERVAL_MS, 250);
});

function statsReport(localType, remoteType, pairExtra) {
  return [
    { id: 'pair1', type: 'candidate-pair', state: 'succeeded', selected: true, localCandidateId: 'lc1', remoteCandidateId: 'rc1', ...(pairExtra || {}) },
    { id: 'lc1', type: 'local-candidate', candidateType: localType },
    { id: 'rc1', type: 'remote-candidate', candidateType: remoteType }
  ];
}

await check('routeFromStats: relay when either selected candidate is relay', () => {
  assert.equal(P.routeFromStats(statsReport('relay', 'host')), 'relay');
  assert.equal(P.routeFromStats(statsReport('host', 'relay')), 'relay');
  assert.equal(P.routeFromStats(statsReport('relay', 'relay')), 'relay');
});

await check('routeFromStats: direct for host/srflx pairs, nominated counts', () => {
  assert.equal(P.routeFromStats(statsReport('host', 'host')), 'direct');
  assert.equal(P.routeFromStats(statsReport('srflx', 'host')), 'direct');
  const nominatedOnly = statsReport('host', 'srflx', { selected: undefined, nominated: true });
  assert.equal(P.routeFromStats(nominatedOnly), 'direct');
  // Map-like RTCStatsReport input
  assert.equal(P.routeFromStats(new Map(statsReport('host', 'host').map(r => [r.id, r]))), 'direct');
});

await check('routeFromStats: unknown when the selected pair cannot be determined', () => {
  assert.equal(P.routeFromStats(null), 'unknown');
  assert.equal(P.routeFromStats([]), 'unknown');
  assert.equal(P.routeFromStats(statsReport('host', 'host', { selected: false, nominated: false })), 'unknown');
  assert.equal(P.routeFromStats(statsReport('host', 'host', { state: 'in-progress' })), 'unknown');
  const missingCandidate = statsReport('host', 'host').filter(r => r.id !== 'rc1');
  assert.equal(P.routeFromStats(missingCandidate), 'unknown');
});

/* Sender harness: records bridge reads and wire messages, acks on done. */
function senderHarness(data, opts) {
  opts = opts || {};
  const events = [];
  const reads = [];
  const chunks = [];
  const progress = [];
  let engine = null;
  const bridge = {
    async fileInfo() { return { name: '素材.mov', size: data.length, sha256: sha256hex(data), type: '' }; },
    async readChunk(path, offset, length) {
      reads.push({ offset, length });
      events.push('read:' + offset);
      if (opts.readErrorAt === offset) throw new Error('read failed');
      return data.subarray(offset, offset + length);
    },
    async recvBegin() { return 'r1'; },
    async recvWrite() {},
    async recvFinish() { return { savedName: '', hashOk: null, sha256: '', received: 0 }; },
    async recvAbort() {}
  };
  const link = {
    open: true,
    maxChunkSize: () => opts.chunkSize || 256 * 1024,
    async waitDrain() {},
    send(msg) {
      if (typeof msg === 'string') {
        const m = JSON.parse(msg);
        events.push('ctrl:' + m.t);
        if (m.t === 'done') {
          setImmediate(() => engine.onMessage(JSON.stringify({ t: 'ack', id: m.id, ok: true, hashOk: true, received: data.length })));
        }
      } else {
        events.push('binary:' + msg.length);
        chunks.push(Buffer.from(msg));
        if (opts.closeAfterChunks && chunks.length >= opts.closeAfterChunks) link.open = false;
      }
    }
  };
  engine = new TransferEngine(bridge, { onSendProgress: p => progress.push({ ...p }) });
  engine.attach(link, 'room', true);
  return { engine, link, reads, chunks, progress, events };
}

await check('sendFile: 1MB bridge reads, 256KB wire chunks, byte-identical', async () => {
  const data = crypto.randomBytes(2 * 1024 * 1024 + 12345);
  const h = senderHarness(data);
  const result = await h.engine.sendFile('/tmp/素材.mov');
  assert.equal(result.ack.ok, true);
  // 1GB would be 1024 reads; here 2MB+tail is exactly 3 reads (was ~129).
  assert.deepEqual(h.reads.map(r => r.length), [1048576, 1048576, 12345]);
  assert.deepEqual(h.reads.map(r => r.offset), [0, 1048576, 2097152]);
  assert.ok(h.chunks.every(c => c.length <= 256 * 1024), 'chunks within SCTP limit');
  assert.equal(h.chunks.length, Math.ceil(data.length / (256 * 1024)));
  assert.deepEqual(Buffer.concat(h.chunks), data);
  // Prefetch: the second 1MB read starts before the first block is sent.
  assert.ok(h.events.indexOf('read:1048576') < h.events.findIndex(e => e.startsWith('binary:')),
    'next block read overlaps sending current block: ' + h.events.slice(0, 4).join(','));
  // Wire order unchanged: meta first, done last.
  assert.equal(h.events[0], 'ctrl:meta');
  assert.equal(h.events[h.events.length - 1], 'ctrl:done');
});

await check('sendFile: chunk splitting honours a smaller SCTP limit exactly', async () => {
  const data = crypto.randomBytes(250001);
  const h = senderHarness(data, { chunkSize: 100000 });
  await h.engine.sendFile('/tmp/素材.mov');
  assert.deepEqual(h.chunks.map(c => c.length), [100000, 100000, 50001]);
  assert.deepEqual(Buffer.concat(h.chunks), data);
  assert.equal(h.reads.length, 1); // one 250KB bridge read, split locally
});

await check('sendFile: progress throttled, start and completion always reported', async () => {
  const data = crypto.randomBytes(3 * 1024 * 1024);
  const h = senderHarness(data, { chunkSize: 16 * 1024 }); // 192 chunks
  await h.engine.sendFile('/tmp/素材.mov');
  assert.ok(h.progress.length <= 4, 'progress calls throttled, got ' + h.progress.length);
  assert.equal(h.progress[0].sent, 0);
  assert.equal(h.progress[h.progress.length - 1].sent, data.length);
});

await check('sendFile: zero-byte file sends one empty chunk, no reads', async () => {
  const h = senderHarness(Buffer.alloc(0));
  const result = await h.engine.sendFile('/tmp/素材.mov');
  assert.equal(result.ack.ok, true);
  assert.equal(h.reads.length, 0);
  assert.deepEqual(h.chunks.map(c => c.length), [0]);
  assert.equal(h.progress[h.progress.length - 1].sent, 0);
});

await check('sendFile: disconnect mid-send rejects, prefetch failure is guarded', async () => {
  const data = crypto.randomBytes(2 * 1024 * 1024);
  // Prefetch of block 2 rejects while block 1 is sending, then the link
  // drops: the send must reject with the disconnect, not crash on an
  // unhandled prefetch rejection.
  const h = senderHarness(data, { closeAfterChunks: 2, readErrorAt: 1048576 });
  await assert.rejects(() => h.engine.sendFile('/tmp/素材.mov'), /接続が切れました/);
  await new Promise(r => setTimeout(r, 30)); // let any stray rejection surface
});

await check('receive: 1MB write batches and throttled progress, byte-identical', async () => {
  const data = crypto.randomBytes(100 * 16 * 1024); // 100 legacy 16KB chunks
  const writes = [];
  const savedChunks = [];
  const progress = [];
  let doneResolve;
  const donePromise = new Promise(r => { doneResolve = r; });
  const bridge = {
    async fileInfo() { throw new Error('unused'); },
    async readChunk() { throw new Error('unused'); },
    async recvBegin() { return 'r1'; },
    async recvWrite(id, bytes) { writes.push(bytes.length); savedChunks.push(Buffer.from(bytes)); },
    async recvFinish(id, expectedSha256, declaredSize) {
      const all = Buffer.concat(savedChunks);
      return { savedName: 'a.bin', hashOk: sha256hex(all) === expectedSha256, sha256: sha256hex(all), received: all.length };
    },
    async recvAbort() {}
  };
  const sentBack = [];
  const link = { open: true, async waitDrain() {}, send(m) { sentBack.push(m); } };
  const engine = new TransferEngine(bridge, {
    onRecvProgress: p => progress.push({ ...p }),
    onRecvDone: r => doneResolve(r)
  });
  engine.attach(link, 'room', true);
  const id = P.makeId();
  engine.onMessage(JSON.stringify({ t: 'meta', id, name: 'a.bin', size: data.length, type: '', sha256: sha256hex(data) }));
  for (let off = 0; off < data.length; off += 16 * 1024) {
    engine.onMessage(data.subarray(off, off + 16 * 1024));
  }
  engine.onMessage(JSON.stringify({ t: 'done', id }));
  const done = await donePromise;
  assert.equal(done.ok, true);
  assert.equal(done.hashOk, true);
  assert.deepEqual(Buffer.concat(savedChunks), data);
  assert.equal(writes[0], 1024 * 1024); // first flush at the 1MB batch size
  assert.ok(writes.length <= 2, 'few large writes, got ' + writes.join(','));
  assert.ok(progress.length <= 3, 'recv progress throttled, got ' + progress.length);
  assert.equal(progress[0].received, 0);
  assert.equal(progress[progress.length - 1].received, data.length);
});

await check('PeerLink: maxChunkSize / connectionRoute / waitDrain thresholds', async () => {
  let stats = statsReport('relay', 'host');
  global.RTCPeerConnection = class {
    constructor() { this.sctp = { maxMessageSize: 256 * 1024 }; }
    async getStats() { return new Map(stats.map(r => [r.id, r])); }
    close() {}
  };
  delete require.cache[require.resolve('../src/signaling.js')];
  const { PeerLink } = require('../src/signaling.js');
  const link = new PeerLink({});
  const listeners = {};
  const dc = {
    readyState: 'open', bufferedAmount: 0, bufferedAmountLowThreshold: 0, binaryType: '',
    addEventListener(name, fn) { listeners[name] = fn; },
    removeEventListener(name) { delete listeners[name]; },
    send() {}, close() { this.readyState = 'closed'; }
  };
  link.attachChannel(dc);
  assert.equal(dc.bufferedAmountLowThreshold, 1024 * 1024);
  assert.equal(link.maxChunkSize(), 256 * 1024);
  assert.equal(await link.connectionRoute(), 'relay');
  stats = statsReport('host', 'host');
  assert.equal(await link.connectionRoute(), 'direct');
  link.pc.sctp = null;
  assert.equal(link.maxChunkSize(), 64 * 1024);
  link.pc.sctp = { maxMessageSize: 16384 };
  assert.equal(link.maxChunkSize(), 16384);
  // waitDrain: below 4MB returns immediately; above it waits for
  // bufferedamountlow (the 1MB low threshold).
  dc.bufferedAmount = 3 * 1024 * 1024;
  await link.waitDrain();
  dc.bufferedAmount = 5 * 1024 * 1024;
  let drained = false;
  const waiting = link.waitDrain().then(() => { drained = true; });
  await new Promise(r => setTimeout(r, 20));
  assert.equal(drained, false);
  dc.bufferedAmount = 1024 * 1024;
  listeners['bufferedamountlow']();
  await waiting;
  assert.equal(drained, true);
});

console.log(passed + ' checks passed');
if (process.exitCode) process.exit(process.exitCode);
