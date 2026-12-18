/* Browser-version pairing tests: loads the delivered index.html in a VM
   with fake DOM/localStorage/MQTT/WebRTC and checks remembered-PC storage,
   the accept-only-if-requested gate, presence probe and QR-less reconnect
   between two browser instances holding reciprocal records.
   Run: node tests/browser-pairing.test.mjs */
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const P = require('../src/protocol.js');
const htmlPath = process.env.SHUN_BROWSER_HTML || new URL('../../shun-transfer-browser/index.html', import.meta.url).pathname;
if (!fs.existsSync(htmlPath)) { console.log('skip - browser index.html not found at ' + htmlPath); process.exit(0); }
const html = fs.readFileSync(htmlPath, 'utf8');
const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]).join('\n;\n');
new vm.Script(script); // syntax check

let passed = 0;
async function check(name, fn) {
  try { await fn(); passed++; console.log('ok -', name); }
  catch (e) { console.error('FAIL -', name, e); process.exitCode = 1; }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

function makeEl(id) {
  return {
    id, style: {}, textContent: '', innerHTML: '', value: '', disabled: false,
    className: '', files: [], children: [], dataset: {},
    addEventListener() {}, setAttribute() {},
    querySelector() { return makeEl('svg'); },
    parentNode: null, nextSibling: null,
    appendChild(child) { child.parentNode = this; this.children.push(child); return child; },
    insertBefore(child, before) {
      child.parentNode = this;
      const i = this.children.indexOf(before);
      if (i < 0) this.children.push(child); else this.children.splice(i, 0, child);
      return child;
    },
    remove() {}, click() {}, select() {}, setSelectionRange() {},
  };
}

/* Fake MQTT broker network (same shape as the web-app regression tests). */
const brokerSubs = new Map();
let codec = null;
class FakeWS {
  constructor(url) {
    this.url = url; this.readyState = 0; this.binaryType = 'arraybuffer';
    setTimeout(() => { this.readyState = 1; this.onopen && this.onopen(); }, 2);
  }
  send(data) {
    const bytes = new Uint8Array(data);
    const { packets } = codec.mqttParsePackets(bytes);
    for (const pkt of packets) {
      if (pkt.type === 1) {
        setTimeout(() => this.onmessage && this.onmessage({ data: new Uint8Array([0x20, 0x02, 0x00, 0x00]).buffer }), 1);
      } else if (pkt.type === 8) {
        let off = 2; const topics = [];
        while (off < pkt.body.length) {
          const tl = (pkt.body[off] << 8) | pkt.body[off + 1];
          topics.push(new TextDecoder().decode(pkt.body.subarray(off + 2, off + 2 + tl)));
          off += 2 + tl + 1;
        }
        if (!brokerSubs.has(this.url)) brokerSubs.set(this.url, new Map());
        const subs = brokerSubs.get(this.url);
        for (const t of topics) {
          if (!subs.has(t)) subs.set(t, new Set());
          subs.get(t).add(this);
        }
      } else if (pkt.type === 3) {
        const subs = brokerSubs.get(this.url) || new Map();
        const targets = subs.get(pkt.topic) || new Set();
        for (const ws of targets) {
          setTimeout(() => ws.onmessage && ws.onmessage({ data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) }), 1);
        }
      }
    }
  }
  close() {
    this.readyState = 3;
    const subs = brokerSubs.get(this.url);
    if (subs) for (const set of subs.values()) set.delete(this);
  }
}
let pcSeq = 0;
const offers = new Map();
function fakeFp(id) {
  return Array.from({ length: 32 }, (_, i) => ((id * 37 + i * 11) % 256).toString(16).padStart(2, '0').toUpperCase()).join(':');
}
function fakeSdp(id, extra) {
  return 'v=0\r\na=fingerprint:sha-256 ' + fakeFp(id) + '\r\n' + extra;
}
class FakeDC {
  constructor() { this.readyState = 'connecting'; this.bufferedAmount = 0; this.bufferedAmountLowThreshold = 0; this.peer = null; }
  send(data) { const peer = this.peer; setTimeout(() => peer && peer.onmessage && peer.onmessage({ data }), 1); }
  close() { this.readyState = 'closed'; this.onclose && this.onclose(); }
}
class FakePC {
  constructor() {
    this.id = ++pcSeq; this.localDescription = null; this.remoteDescription = null;
    this.iceGatheringState = 'complete'; this.connectionState = 'new'; this.dc = null;
  }
  createDataChannel() { this.dc = new FakeDC(); return this.dc; }
  async createOffer() { const sdp = fakeSdp(this.id, 'x-offer:' + this.id + ':' + Math.random()); offers.set(this.id, this); return { type: 'offer', sdp }; }
  async createAnswer() { const offerId = this.remoteDescription.sdp.match(/x-offer:(\d+):/)[1]; return { type: 'answer', sdp: fakeSdp(this.id, 'x-answer-for:' + offerId) }; }
  async setLocalDescription(d) { this.localDescription = d; }
  async setRemoteDescription(d) {
    this.remoteDescription = d;
    if (d.type === 'answer') {
      const offerer = offers.get(Number(d.sdp.match(/x-answer-for:(\d+)/)[1]));
      const answerer = offerer._answerer;
      offerer.dc.peer = answerer.dc; answerer.dc.peer = offerer.dc;
      setTimeout(() => {
        answerer.ondatachannel && answerer.ondatachannel({ channel: answerer.dc });
        offerer.dc.readyState = 'open'; answerer.dc.readyState = 'open';
        offerer.dc.onopen && offerer.dc.onopen();
        answerer.dc.onopen && answerer.dc.onopen();
      }, 5);
    } else if (d.type === 'offer') {
      const offerer = offers.get(Number(d.sdp.match(/x-offer:(\d+):/)[1]));
      offerer._answerer = this;
      this.dc = new FakeDC();
    }
  }
  async addIceCandidate() {}
  addEventListener() {} removeEventListener() {}
  async getStats() { return new Map(); }
  close() {}
}

function makeSandbox() {
  const elements = {};
  const store = new Map();
  const sandbox = {
    console, setTimeout, clearTimeout, setInterval, clearInterval,
    TextEncoder, TextDecoder, URL, URLSearchParams, Blob, Response,
    CompressionStream, DecompressionStream, atob, btoa, crypto,
    document: {
      readyState: 'complete',
      getElementById: id => elements[id] || (elements[id] = makeEl(id)),
      createElement: tag => makeEl(tag),
      body: makeEl('body'),
      addEventListener() {},
    },
    location: { origin: 'https://sukechi.github.io', pathname: '/shun-transfer/', search: '' },
    navigator: { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)' },
    localStorage: {
      getItem: k => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: k => store.delete(k),
    },
    WebSocket: FakeWS,
    RTCPeerConnection: FakePC,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.isSecureContext = true;
  URL.createObjectURL = () => 'blob:fake';
  vm.createContext(sandbox);
  vm.runInContext(script, sandbox);
  return sandbox;
}
const get = (sb, expr) => vm.runInContext(expr, sb);

const sb = makeSandbox();
codec = { mqttParsePackets: sb.mqttParsePackets };

await check('browser pairId derivation matches native protocol', () => {
  const secret = 'ab'.repeat(32);
  assert.equal(sb.pairIdFromSecret(secret), P.pairIdFromSecret(secret));
  assert.equal(sb.pairTopics(sb.pairIdFromSecret(secret)).presence,
    P.pairTopics(P.pairIdFromSecret(secret)).presence);
  assert.equal(sb.isOfferer('aaa', 'bbb'), P.isOfferer('aaa', 'bbb'));
});

await check('browser verification code matches native and is symmetric', () => {
  const a = 'v=0\r\na=fingerprint:sha-256 11:22:33:44\r\n';
  const b = 'v=0\r\na=fingerprint:sha-256 AA:BB:CC:DD\r\n';
  assert.equal(sb.verificationCode(a, b), P.verificationCode(a, b));
  assert.equal(sb.verificationCode(a, b), sb.verificationCode(b, a));
});

await check('saved PCs: multiple stored in localStorage, remove one', () => {
  const rec1 = { peerId: 'pc-edit-0001', peerName: '編集PC', secret: 'ab'.repeat(32) };
  rec1.pairId = sb.pairIdFromSecret(rec1.secret);
  const rec2 = { peerId: 'pc-work-0002', peerName: '作業PC', secret: 'cd'.repeat(32) };
  rec2.pairId = sb.pairIdFromSecret(rec2.secret);
  sb.saveSavedPcs(sb.upsertPairing(sb.upsertPairing([], rec1), rec2));
  assert.equal(sb.loadSavedPcs().length, 2);
  sb.saveSavedPcs(sb.removePairing(sb.loadSavedPcs(), 'pc-edit-0001'));
  const left = sb.loadSavedPcs();
  assert.equal(left.length, 1);
  assert.equal(left[0].peerName, '作業PC');
});

await check('unsolicited pairing record is not accepted', () => {
  const rec = { peerId: 'pc-edit-0001', peerName: '編集PC', secret: 'ab'.repeat(32) };
  rec.pairId = sb.pairIdFromSecret(rec.secret);
  assert.equal(sb.shouldAcceptIphonePairRecord(false, rec, 'pc-edit-0001'), false);
  assert.equal(sb.shouldAcceptIphonePairRecord(true, rec, 'pc-edit-0001'), true);
  assert.equal(sb.shouldAcceptIphonePairRecord(true, { ...rec, secret: 'short' }, 'pc-edit-0001'), false);
  // Record for a different PC than the one displayed: refused.
  assert.equal(sb.shouldAcceptIphonePairRecord(true, rec, 'pc-work-0002'), false);
  assert.equal(sb.shouldAcceptIphonePairRecord(true, rec, null), false);
});

await check('device id is stable across calls (localStorage)', () => {
  const id1 = sb.myDeviceId();
  assert.ok(sb.isValidPeerId(id1));
  assert.equal(sb.myDeviceId(), id1);
  assert.equal(sb.myDeviceName(), 'iPhone');
});

await check('QR-less reconnect between reciprocal saved records + presence probe', async () => {
  brokerSubs.clear(); offers.clear();
  const iphone = makeSandbox();
  const pcSide = makeSandbox();
  codec = { mqttParsePackets: iphone.mqttParsePackets };
  const secret = iphone.randomHex(32);
  const iphoneId = iphone.myDeviceId();
  const pcId = 'pc-edit-0001';
  const recOnIphone = { peerId: pcId, peerName: '編集PC', secret, pairId: iphone.pairIdFromSecret(secret) };
  const recOnPc = { peerId: iphoneId, peerName: 'iPhone', secret, pairId: iphone.pairIdFromSecret(secret) };
  iphone.saveSavedPcs([recOnIphone]);
  // PC side waits like the resident app: connectSavedPc with its record
  // beats presence on the pair topics (device id fixed to the PC's).
  vm.runInContext("localStorage.setItem('shun-device-id', '" + pcId + "')", pcSide);
  const pcConnect = pcSide.connectSavedPc(recOnPc);
  await sleep(300);
  const online = await iphone.probeSavedPc(recOnIphone, 3000);
  assert.equal(online, true, 'presence probe sees the PC online');
  await iphone.connectSavedPc(recOnIphone);
  await pcConnect;
  assert.equal(get(iphone, 'dc && dc.readyState'), 'open');
  assert.equal(get(pcSide, 'dc && dc.readyState'), 'open');
  assert.equal(get(iphone, 'savedMode && savedMode.peerName'), '編集PC');
  // Channel open is NOT enough: transfers stay held until the hello
  // challenge-response proves the secret on both sides.
  assert.equal(get(iphone, 'savedAuthenticated'), false);
  assert.equal(get(iphone, "document.getElementById('file-input').disabled"), true);
  assert.equal(get(iphone, 'savedTransferReady()'), false);
  // PC (resident app role) says native-hello with its challenge; the
  // iPhone answers with its proof, and the PC answers the iPhone's.
  const pcChallenge = get(pcSide, 'savedAuthChallenge');
  get(pcSide, 'dc').send(JSON.stringify({ t: 'native-hello', deviceId: pcId, name: '編集PC', challenge: pcChallenge }));
  await sleep(100);
  assert.equal(get(pcSide, 'savedAuthenticated'), true, 'PC verified iPhone proof');
  const iphoneChallenge = get(iphone, 'savedAuthChallenge');
  const proof = pcSide.helloAuth(secret, {
    senderId: pcId, recipientId: iphoneId,
    senderSdp: get(pcSide, 'pc.localDescription.sdp'),
    recipientSdp: get(pcSide, 'pc.remoteDescription.sdp'),
    challenge: iphoneChallenge
  });
  get(pcSide, 'dc').send(JSON.stringify({ t: 'saved-auth', deviceId: pcId, proof }));
  await sleep(100);
  assert.equal(get(iphone, 'savedAuthenticated'), true, 'iPhone verified PC proof');
  assert.equal(get(iphone, "document.getElementById('file-input').disabled"), false);
  // Unpair from the iPhone side removes its record, closes its saved
  // mode, and propagates to the PC over the authenticated link.
  iphone.forgetPc(pcId);
  assert.equal(iphone.loadSavedPcs().length, 0);
  assert.equal(get(iphone, 'savedMode'), null);
  await sleep(150);
  assert.equal(get(pcSide, 'savedMode'), null, 'unpair propagated and PC closed saved mode');
});

await check('browser auth proofs match native and reject impersonation', () => {
  const secret = 'ab'.repeat(32);
  const wrong = 'cd'.repeat(32);
  const sdpA = fakeSdp(301, 'x');
  const sdpB = fakeSdp(302, 'x');
  const challenge = 'ef'.repeat(16);
  const fields = { senderId: 'pc-edit-0001', recipientId: 'iphone-device-1', senderSdp: sdpA, recipientSdp: sdpB, challenge };
  assert.equal(sb.helloAuth(secret, fields), P.helloAuth(secret, fields));
  assert.equal(sb.helloAuthOk(secret, { ...fields, proof: sb.helloAuth(secret, fields) }), true);
  assert.equal(sb.helloAuthOk(secret, { ...fields, proof: sb.helloAuth(wrong, fields) }), false);
  assert.equal(sb.helloAuthOk(secret, { ...fields }), false);
  const rec = { peerId: 'pc-edit-0001', peerName: '編集PC', secret, pairId: sb.pairIdFromSecret(secret) };
  const now = Date.now();
  assert.equal(sb.presenceMessageOk(rec, { deviceId: 'pc-edit-0001', ts: now, auth: sb.presenceProof(secret, 'pc-edit-0001', now) }, now), true);
  assert.equal(sb.presenceMessageOk(rec, { deviceId: 'pc-edit-0001', ts: now }, now), false);
  assert.equal(sb.presenceMessageOk(rec, { deviceId: 'pc-edit-0001', ts: now, auth: sb.presenceProof(wrong, 'pc-edit-0001', now) }, now), false);
  const answer = { kind: 'answer', id: 's1', senderId: 'pc-edit-0001', recipientId: 'iphone-device-1', senderSdp: sdpA, recipientSdp: sdpB };
  assert.equal(sb.signalAuthOk(secret, { ...answer, auth: sb.signalAuth(secret, answer) }), true);
  assert.equal(sb.signalAuthOk(secret, { ...answer, auth: sb.signalAuth(wrong, answer) }), false);
  assert.equal(sb.unpairMessageOk({ linkKind: 'saved', authenticated: true, entryPeerId: 'pc-edit-0001', msgDeviceId: 'pc-edit-0001' }), true);
  assert.equal(sb.unpairMessageOk({ linkKind: 'room', authenticated: true, entryPeerId: 'pc-edit-0001', msgDeviceId: 'pc-edit-0001' }), false);
  assert.equal(sb.unpairMessageOk({ linkKind: 'saved', authenticated: false, entryPeerId: 'pc-edit-0001', msgDeviceId: 'pc-edit-0001' }), false);
});

await check('browser cap: 9th PC refused, oldest kept', () => {
  let list = [];
  for (let i = 0; i < 8; i++) {
    const rec = { peerId: 'pc-device-' + i, peerName: 'PC' + i, secret: 'ab'.repeat(32) };
    rec.pairId = sb.pairIdFromSecret(rec.secret);
    const r = sb.tryUpsertPairing(list, rec);
    assert.equal(r.ok, true);
    list = r.list;
  }
  const ninth = { peerId: 'pc-device-9', peerName: 'PC9', secret: 'cd'.repeat(32) };
  ninth.pairId = sb.pairIdFromSecret(ninth.secret);
  const r = sb.tryUpsertPairing(list, ninth);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'full');
  assert.equal(r.list.length, 8);
  assert.ok(sb.findPairing(r.list, 'pc-device-0'));
  assert.equal(sb.pairingListFull(list, 'pc-device-9'), true);
});

await check('nativePeer pinned; pair record must match displayed PC', async () => {
  const box = makeSandbox();
  const sent = [];
  vm.runInContext(`dc = { readyState: 'open', send: m => globalThis.__sent.push(m), close() {} };
    pc = { localDescription: { sdp: ${JSON.stringify(fakeSdp(401, 'x'))} }, remoteDescription: { sdp: ${JSON.stringify(fakeSdp(402, 'x'))} }, close() {} };`, box);
  box.__sent = sent;
  await box.handleDCMessage(JSON.stringify({ t: 'native-hello', deviceId: 'pc-edit-0001', name: '編集PC' }));
  assert.equal(get(box, 'nativePeer.deviceId'), 'pc-edit-0001');
  // A second hello naming another PC does not swap the displayed peer.
  await box.handleDCMessage(JSON.stringify({ t: 'native-hello', deviceId: 'pc-evil-9999', name: '偽PC' }));
  assert.equal(get(box, 'nativePeer.deviceId'), 'pc-edit-0001');
  vm.runInContext('pairRequestPending = true', box);
  const evilSecret = 'cd'.repeat(32);
  await box.handleDCMessage(JSON.stringify({
    t: 'iphone-pair', deviceId: 'pc-evil-9999', name: '偽PC',
    secret: evilSecret, pairId: box.pairIdFromSecret(evilSecret)
  }));
  assert.equal(box.loadSavedPcs().length, 0, 'record for non-displayed PC not saved');
  vm.runInContext('pairRequestPending = true', box);
  const goodSecret = 'ab'.repeat(32);
  await box.handleDCMessage(JSON.stringify({
    t: 'iphone-pair', deviceId: 'pc-edit-0001', name: '編集PC',
    secret: goodSecret, pairId: box.pairIdFromSecret(goodSecret)
  }));
  assert.equal(box.loadSavedPcs().length, 1);
  assert.equal(box.loadSavedPcs()[0].peerId, 'pc-edit-0001');
});

await check('unpair from a room link is ignored; authenticated saved unpair closes', async () => {
  const box = makeSandbox();
  const secret = 'ab'.repeat(32);
  const rec = { peerId: 'pc-edit-0001', peerName: '編集PC', secret, pairId: box.pairIdFromSecret(secret) };
  box.saveSavedPcs([rec]);
  let closed = false;
  box.__close = () => { closed = true; };
  vm.runInContext(`dc = { readyState: 'open', send() {}, close() { globalThis.__close(); } };
    pc = { localDescription: { sdp: '' }, remoteDescription: { sdp: '' }, close() {} };
    nativePeer = { deviceId: 'pc-edit-0001', name: '編集PC' };`, box);
  // Room link (savedMode null): forged unpair must not delete the record.
  await box.handleDCMessage(JSON.stringify({ t: 'iphone-unpair', deviceId: 'pc-edit-0001' }));
  assert.equal(box.loadSavedPcs().length, 1);
  // Saved link but not yet authenticated: also ignored.
  vm.runInContext(`savedMode = ${JSON.stringify(rec)}; savedAuthenticated = false;`, box);
  await box.handleDCMessage(JSON.stringify({ t: 'iphone-unpair', deviceId: 'pc-edit-0001' }));
  assert.equal(box.loadSavedPcs().length, 1);
  // Authenticated saved link: honoured, record removed, DC closed.
  vm.runInContext('savedAuthenticated = true', box);
  await box.handleDCMessage(JSON.stringify({ t: 'iphone-unpair', deviceId: 'pc-edit-0001' }));
  assert.equal(box.loadSavedPcs().length, 0);
  assert.equal(get(box, 'savedMode'), null);
  assert.equal(closed, true);
});

await check('meta before hello proof is rejected, nothing received', async () => {
  const box = makeSandbox();
  const secret = 'ab'.repeat(32);
  const rec = { peerId: 'pc-edit-0001', peerName: '編集PC', secret, pairId: box.pairIdFromSecret(secret) };
  const sent = [];
  box.__sent = sent;
  vm.runInContext(`dc = { readyState: 'open', send: m => globalThis.__sent.push(m), close() {} };
    pc = { localDescription: { sdp: ${JSON.stringify(fakeSdp(501, 'x'))} }, remoteDescription: { sdp: ${JSON.stringify(fakeSdp(502, 'x'))} }, close() {} };
    savedMode = ${JSON.stringify(rec)}; savedAuthenticated = false;`, box);
  await box.handleDCMessage(JSON.stringify({ t: 'meta', id: 'm1', name: 'evil.bin', size: 4, type: '', sha256: '' }));
  assert.equal(get(box, 'recvState'), null);
  assert.equal(JSON.parse(sent[sent.length - 1]).ok, false);
  // Wrong-proof saved-auth closes the connection.
  vm.runInContext('savedAuthChallenge = "' + 'aa'.repeat(16) + '"', box);
  let closed = false;
  box.__close = () => { closed = true; };
  vm.runInContext('dc.close = () => globalThis.__close()', box);
  await box.handleDCMessage(JSON.stringify({ t: 'saved-auth', deviceId: 'pc-edit-0001', proof: '00'.repeat(32) }));
  assert.equal(get(box, 'savedAuthenticated'), false);
  assert.equal(closed, true);
});

await check('DC close during broker attempts keeps savedMode', async () => {
  const box = makeSandbox();
  const secret = 'ab'.repeat(32);
  const rec = { peerId: 'pc-edit-0001', peerName: '編集PC', secret, pairId: box.pairIdFromSecret(secret) };
  vm.runInContext(`savedMode = ${JSON.stringify(rec)}; savedConnecting = true; role = 'send';`, box);
  const channel = { readyState: 'open', binaryType: '', bufferedAmountLowThreshold: 0, send() {}, close() { this.readyState = 'closed'; } };
  box.setupDC(channel);
  channel.onclose();
  assert.equal(get(box, 'savedMode && savedMode.peerId'), 'pc-edit-0001', 'savedMode survives broker attempt close');
  vm.runInContext('savedConnecting = false', box);
  channel.onclose();
  assert.equal(get(box, 'savedMode'), null, 'final close clears savedMode');
});

await check('receive nodes borrowed for saved card, restored for normal receive', () => {
  const box = makeSandbox();
  const recvPanel = box.document.createElement('div');
  const slot = box.document.getElementById('saved-recv-slot');
  for (const id of ['recv-wait', 'recv-progress-wrap', 'recv-list']) {
    recvPanel.appendChild(box.document.getElementById(id));
  }
  box.moveRecvCardToSaved();
  assert.equal(box.document.getElementById('recv-list').parentNode, slot);
  box.restoreRecvNodes();
  assert.equal(box.document.getElementById('recv-list').parentNode, recvPanel);
  assert.equal(box.document.getElementById('recv-progress-wrap').parentNode, recvPanel);
  assert.equal(box.document.getElementById('recv-wait').parentNode, recvPanel);
});

await check('saved-link close aborts and drops recvState (disk/opfs/memory)', async () => {
  for (const mode of ['disk', 'opfs', 'memory']) {
    const box = makeSandbox();
    const secret = 'ab'.repeat(32);
    const rec = { peerId: 'pc-edit-0001', peerName: '編集PC', secret, pairId: box.pairIdFromSecret(secret) };
    let aborted = 0;
    box.__abort = () => { aborted++; };
    vm.runInContext(`savedMode = ${JSON.stringify(rec)}; savedConnecting = false; role = 'send';
      recvState = { meta: { id: 'm1', name: 'big.bin', size: 10 }, chunks: [new Uint8Array(3)],
        received: 3, mode: '${mode}', failureReason: null,
        writable: ${mode === 'disk' ? "{ abort: async () => globalThis.__abort() }" : 'null'},
        opfs: ${mode === 'opfs' ? "{ name: 'tmp1', writer: { abort: async () => globalThis.__abort() } }" : 'null'} };`, box);
    const channel = { readyState: 'open', binaryType: '', bufferedAmountLowThreshold: 0, send() {}, close() { this.readyState = 'closed'; } };
    box.setupDC(channel);
    channel.onclose();
    assert.equal(get(box, 'recvState'), null, mode + ': recvState dropped on saved close');
    await sleep(20);
    assert.equal(aborted, mode === 'memory' ? 0 : 1, mode + ': writer aborted');
    assert.equal(get(box, 'savedMode'), null);
  }
  // Even while another broker attempt is running, the closed channel's
  // partial receive is dropped (savedMode itself is kept for reconnect).
  const box = makeSandbox();
  const secret = 'ab'.repeat(32);
  const rec = { peerId: 'pc-edit-0001', peerName: '編集PC', secret, pairId: box.pairIdFromSecret(secret) };
  let aborted = 0;
  box.__abort = () => { aborted++; };
  vm.runInContext(`savedMode = ${JSON.stringify(rec)}; savedConnecting = true; role = 'send';
    recvState = { meta: { id: 'm1', name: 'big.bin', size: 10 }, chunks: [], received: 3,
      mode: 'disk', failureReason: null, writable: { abort: async () => globalThis.__abort() }, opfs: null };`, box);
  const channel = { readyState: 'open', binaryType: '', bufferedAmountLowThreshold: 0, send() {}, close() { this.readyState = 'closed'; } };
  box.setupDC(channel);
  channel.onclose();
  assert.equal(get(box, 'recvState'), null, 'recvState dropped during broker attempts');
  assert.equal(get(box, 'savedMode && savedMode.peerId'), 'pc-edit-0001', 'savedMode kept');
  await sleep(20);
  assert.equal(aborted, 1);
});

console.log(passed + ' checks passed');
if (process.exitCode) process.exit(process.exitCode);
