/* Interop simulation: native TransferEngine <-> a mock peer that speaks
   the web app's exact wire protocol (meta/chunk/done/ack, 16KB chunks,
   SHA-256 verification, declared-size overrun abort).
   Run: node tests/transfer.test.mjs */
import { createRequire } from 'node:module';
import assert from 'node:assert';
import crypto from 'node:crypto';

const require = createRequire(import.meta.url);
const P = require('../src/protocol.js');
const { TransferEngine } = require('../src/transfer.js');

function sha256hex(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }

class MockLink {
  constructor() { this.open = true; this.peer = null; this.onmessage = null; }
  send(data) { const peer = this.peer; setImmediate(() => peer && peer.deliver(data)); }
  deliver(data) { if (this.onmessage) this.onmessage(data); }
  async waitDrain() {}
}

/* Mock Rust bridge backed by in-memory files. */
function mockBridge(files) {
  const recvs = new Map();
  let n = 0;
  return {
    saved: {},
    async fileInfo(path) {
      const data = files[path];
      if (!data) throw new Error('not found: ' + path);
      return { name: path.split('/').pop(), size: data.length, sha256: sha256hex(data), type: '' };
    },
    async readChunk(path, offset, length) { return files[path].subarray(offset, offset + length); },
    async recvBegin(name) { const id = 'r' + (++n); recvs.set(id, { name, chunks: [], received: 0 }); return id; },
    async recvWrite(id, bytes) { const r = recvs.get(id); r.chunks.push(Buffer.from(bytes)); r.received += bytes.length; },
    async recvFinish(id, expectedSha256, declaredSize) {
      const r = recvs.get(id);
      const data = Buffer.concat(r.chunks);
      const hash = sha256hex(data);
      const hashOk = expectedSha256 ? hash === expectedSha256.toLowerCase() : null;
      const sizeOk = r.received === declaredSize;
      const savedName = (sizeOk && hashOk !== false) ? r.name : '';
      if (savedName) this.saved[savedName] = data;
      return { savedName, hashOk, sha256: hash, received: r.received };
    },
    async recvAbort(id) { recvs.delete(id); }
  };
}

/* A peer implementing the web app's receiver semantics directly. */
class WebAppPeer {
  constructor(link) {
    this.link = link;
    this.state = null;
    this.saved = {};
    link.onmessage = data => this.handle(data);
  }
  handle(data) {
    if (typeof data === 'string') {
      const msg = JSON.parse(data);
      if (msg.t === 'meta') {
        const meta = P.validateMeta(msg);
        assert.ok(meta, 'web peer accepts native meta');
        this.state = { meta, chunks: [], received: 0 };
      } else if (msg.t === 'done' && this.state && this.state.meta.id === msg.id) {
        const st = this.state; this.state = null;
        const data = Buffer.concat(st.chunks);
        const hash = sha256hex(data);
        const sizeOk = st.received === st.meta.size;
        const hashOk = st.meta.sha256 ? hash === st.meta.sha256.toLowerCase() : null;
        const ok = sizeOk && hashOk !== false;
        if (ok) this.saved[st.meta.name] = data;
        this.link.send(JSON.stringify({ t: 'ack', id: st.meta.id, ok, received: st.received, reason: ok ? '' : 'mismatch', hashOk, sha256: hash }));
      }
      return;
    }
    const chunk = Buffer.from(data);
    assert.ok(chunk.length <= P.CHUNK_SIZE, 'chunk within web-app chunk size');
    this.state.received += chunk.length;
    assert.ok(this.state.received <= this.state.meta.size, 'no declared-size overrun');
    this.state.chunks.push(chunk);
  }
}

let passed = 0;
async function check(name, fn) {
  try { await fn(); passed++; console.log('ok -', name); }
  catch (e) { console.error('FAIL -', name, e); process.exitCode = 1; }
}

function wireEngine(bridge, hooks) {
  const engine = new TransferEngine(bridge, hooks || {});
  const a = new MockLink(); const b = new MockLink();
  a.peer = b; b.peer = a;
  engine.attach(a, 'room', true);
  a.onmessage = data => engine.onMessage(data);
  return { engine, engineLink: a, peerLink: b };
}

await check('native -> web-app peer: byte-identical transfer with hash ack', async () => {
  const data = crypto.randomBytes(200000);
  const bridge = mockBridge({ '/tmp/素材.mov': data });
  const { engine, peerLink } = wireEngine(bridge);
  const peer = new WebAppPeer(peerLink);
  const result = await engine.sendFile('/tmp/素材.mov');
  assert.equal(result.ack.ok, true);
  assert.equal(result.ack.hashOk, true);
  assert.deepEqual(peer.saved['素材.mov'], data);
});

await check('native -> web-app peer: zero-byte file', async () => {
  const bridge = mockBridge({ '/tmp/empty.txt': Buffer.alloc(0) });
  const { engine, peerLink } = wireEngine(bridge);
  const peer = new WebAppPeer(peerLink);
  const result = await engine.sendFile('/tmp/empty.txt');
  assert.equal(result.ack.ok, true);
  assert.equal(peer.saved['empty.txt'].length, 0);
});

await check('web-app sender -> native: receive, verify, save', async () => {
  const data = crypto.randomBytes(150000);
  const bridge = mockBridge({});
  let doneResolve;
  const donePromise = new Promise(r => { doneResolve = r; });
  const { engine, peerLink } = wireEngine(bridge, { onRecvDone: r => doneResolve(r) });
  // Web-app style sender
  const id = P.makeId();
  peerLink.send(JSON.stringify({ t: 'meta', id, name: '写真.jpg', size: data.length, type: 'image/jpeg', sha256: sha256hex(data) }));
  for (const step of P.chunkPlan(data.length)) peerLink.send(data.subarray(step.offset, step.offset + step.length));
  peerLink.send(JSON.stringify({ t: 'done', id }));
  const done = await donePromise;
  assert.equal(done.ok, true);
  assert.equal(done.hashOk, true);
  assert.deepEqual(bridge.saved['写真.jpg'], data);
});

await check('corrupted transfer is rejected and not saved', async () => {
  const data = crypto.randomBytes(50000);
  const bridge = mockBridge({});
  let doneResolve;
  const donePromise = new Promise(r => { doneResolve = r; });
  const { peerLink } = wireEngine(bridge, { onRecvDone: r => doneResolve(r) });
  const id = P.makeId();
  peerLink.send(JSON.stringify({ t: 'meta', id, name: 'bad.mov', size: data.length, type: '', sha256: sha256hex(data) }));
  const corrupted = Buffer.from(data); corrupted[10] ^= 0xff;
  for (const step of P.chunkPlan(corrupted.length)) peerLink.send(corrupted.subarray(step.offset, step.offset + step.length));
  peerLink.send(JSON.stringify({ t: 'done', id }));
  const done = await donePromise;
  assert.equal(done.ok, false);
  assert.equal(bridge.saved['bad.mov'], undefined);
});

await check('declared-size overrun aborts receive', async () => {
  const bridge = mockBridge({});
  let doneResolve;
  const donePromise = new Promise(r => { doneResolve = r; });
  const { peerLink } = wireEngine(bridge, { onRecvDone: r => doneResolve(r) });
  const id = P.makeId();
  peerLink.send(JSON.stringify({ t: 'meta', id, name: 'over.bin', size: 10, type: '', sha256: '' }));
  peerLink.send(Buffer.alloc(100));
  const done = await donePromise;
  assert.equal(done.ok, false);
  assert.match(done.reason, /申告サイズ/);
});

await check('receive confirmation refusal sends negative ack', async () => {
  const bridge = mockBridge({});
  const { engine, peerLink } = wireEngine(bridge, { confirmReceive: async () => false });
  let ackMsg = null;
  peerLink.onmessage = data => { if (typeof data === 'string') ackMsg = JSON.parse(data); };
  const id = P.makeId();
  peerLink.send(JSON.stringify({ t: 'meta', id, name: 'nope.mov', size: 5, type: '', sha256: '' }));
  await new Promise(r => setTimeout(r, 50));
  assert.equal(ackMsg.t, 'ack');
  assert.equal(ackMsg.ok, false);
  void engine;
});

await check('unauthenticated saved link: send refused, receive never saved', async () => {
  const bridge = mockBridge({ '/tmp/secret.mov': Buffer.from('secret') });
  const engine = new TransferEngine(bridge, {});
  const a = new MockLink(); const b = new MockLink();
  a.peer = b; b.peer = a;
  engine.attach(a, 'paired', false); // saved link, hello proof not yet verified
  a.onmessage = data => engine.onMessage(data);
  await assert.rejects(() => engine.sendFile('/tmp/secret.mov'), /本人確認/);
  let ackMsg = null;
  b.onmessage = data => { if (typeof data === 'string') ackMsg = JSON.parse(data); };
  const data = Buffer.from('evil');
  const id = P.makeId();
  b.send(JSON.stringify({ t: 'meta', id, name: 'evil.bin', size: data.length, type: '', sha256: sha256hex(data) }));
  b.send(data);
  b.send(JSON.stringify({ t: 'done', id }));
  await new Promise(r => setTimeout(r, 80));
  assert.equal(ackMsg && ackMsg.ok, false);
  assert.deepEqual(bridge.saved, {});
  // After the proof verifies, the same engine receives normally.
  engine.setTransferReady(true);
  const id2 = P.makeId();
  b.send(JSON.stringify({ t: 'meta', id: id2, name: 'ok.bin', size: data.length, type: '', sha256: sha256hex(data) }));
  b.send(data);
  b.send(JSON.stringify({ t: 'done', id: id2 }));
  await new Promise(r => setTimeout(r, 80));
  assert.deepEqual(bridge.saved['ok.bin'], data);
});

console.log(passed + ' checks passed');
if (process.exitCode) process.exit(process.exitCode);
