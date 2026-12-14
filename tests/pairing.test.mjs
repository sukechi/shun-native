/* Pairing + drop-launch tests (v0.2.0).
   - launchDecision: icon drop never shows the window when setup is done
   - iPhone pairing gate: no approval -> no record; wrong peer -> no record
   - remembered records: multiple PCs/iPhones, replace, remove, tamper check
   - PairConnector: PC <-> iPhone QR-less reconnect over fake MQTT/WebRTC
   Run: node tests/pairing.test.mjs */
import { createRequire } from 'node:module';
import assert from 'node:assert';

const require = createRequire(import.meta.url);
const P = require('../src/protocol.js');

let passed = 0;
async function check(name, fn) {
  try { await fn(); passed++; console.log('ok -', name); }
  catch (e) { console.error('FAIL -', name, e); process.exitCode = 1; }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* ---- drop / launch decision ---- */
await check('drop with setup complete: window stays hidden, paths queued', () => {
  assert.deepEqual(P.launchDecision({ hasPaths: true, setupComplete: true }),
    { showWindow: false, queuePaths: true, reason: 'drop' });
});
await check('drop before setup: setup window may show', () => {
  assert.equal(P.launchDecision({ hasPaths: true, setupComplete: false }).showWindow, true);
});
await check('plain launch opens window as before', () => {
  assert.equal(P.launchDecision({ hasPaths: false, setupComplete: true }).showWindow, true);
  assert.equal(P.launchDecision({ hasPaths: false, setupComplete: false }).showWindow, true);
  assert.equal(P.launchDecision({}).showWindow, true);
});
await check('autostart launch stays in the tray, manual launch opens', () => {
  assert.deepEqual(P.launchDecision({ hasPaths: false, setupComplete: true, autostart: true }),
    { showWindow: false, queuePaths: false, reason: 'autostart' });
  assert.equal(P.launchDecision({ hasPaths: false, setupComplete: true, autostart: false }).showWindow, true);
});

/* ---- remembered pairing records ---- */
const secret1 = 'ab'.repeat(32);
const secret2 = 'cd'.repeat(32);
await check('pairing record roundtrip + pairId derivation', () => {
  const rec = P.makePairingRecord('iphone-device-1', 'iPhone', secret1);
  assert.equal(rec.pairId, P.pairIdFromSecret(secret1));
  assert.equal(rec.pairId.length, 32);
  assert.deepEqual(P.sanitizePairingRecord(rec), rec);
});
await check('tampered / weak records are rejected', () => {
  const rec = P.makePairingRecord('iphone-device-1', 'iPhone', secret1);
  assert.equal(P.sanitizePairingRecord({ ...rec, pairId: '0'.repeat(32) }), null);
  assert.equal(P.sanitizePairingRecord({ ...rec, secret: 'short' }), null);
  assert.equal(P.sanitizePairingRecord({ ...rec, peerId: 'x' }), null);
  assert.equal(P.makePairingRecord('iphone-device-1', 'iPhone', 'zz'.repeat(32)), null);
  assert.equal(P.sanitizePairingRecord(null), null);
});
await check('multiple PCs remembered, replace same peer, remove one', () => {
  let list = [];
  list = P.upsertPairing(list, P.makePairingRecord('pc-edit-0001', '編集PC', secret1));
  list = P.upsertPairing(list, P.makePairingRecord('pc-work-0002', '作業PC', secret2));
  assert.equal(list.length, 2);
  assert.equal(P.findPairing(list, 'pc-work-0002').peerName, '作業PC');
  // Re-pairing the same PC replaces the secret instead of duplicating.
  list = P.upsertPairing(list, P.makePairingRecord('pc-edit-0001', '編集PC', secret2));
  assert.equal(list.length, 2);
  assert.equal(P.findPairing(list, 'pc-edit-0001').secret, secret2);
  list = P.removePairing(list, 'pc-edit-0001');
  assert.equal(list.length, 1);
  assert.equal(P.findPairing(list, 'pc-edit-0001'), null);
  assert.equal(P.findPairing(list, 'pc-work-0002').peerName, '作業PC');
});
await check('saved-link hello must name the remembered peer', () => {
  const rec = P.makePairingRecord('iphone-device-1', 'iPhone', secret1);
  assert.equal(P.savedLinkHelloOk(rec, 'iphone-device-1'), true);
  assert.equal(P.savedLinkHelloOk(rec, 'someone-else-99'), false);
  assert.equal(P.savedLinkHelloOk(rec, ''), false);
  assert.equal(P.savedLinkHelloOk(null, 'iphone-device-1'), false);
});

/* ---- approval gate: room code alone never registers anyone ---- */
await check('pairing request without PC approval creates nothing', () => {
  const gate = P.createIphonePairingGate();
  const res = gate.request({ peerId: 'iphone-device-1', peerName: 'iPhone', linkKind: 'room' });
  assert.equal(res.ok, true);
  // No approve() call -> nothing to mint a secret from.
  assert.equal(gate.approve('someone-else-99'), null);
  assert.ok(gate.pending(), 'still pending, not registered');
  gate.reject('iphone-device-1');
  assert.equal(gate.pending(), null);
  assert.equal(gate.approve('iphone-device-1'), null);
});
await check('requests off the QR room link are refused', () => {
  const gate = P.createIphonePairingGate();
  assert.equal(gate.request({ peerId: 'iphone-device-1', peerName: 'iPhone', linkKind: 'iphone' }).ok, false);
  assert.equal(gate.request({ peerId: 'iphone-device-1', peerName: 'iPhone', linkKind: 'paired' }).ok, false);
  assert.equal(gate.request({ peerId: 'bad', peerName: 'x', linkKind: 'room' }).ok, false);
  assert.equal(gate.pending(), null);
});
await check('only one pending request at a time', () => {
  const gate = P.createIphonePairingGate();
  assert.equal(gate.request({ peerId: 'iphone-device-1', peerName: 'iPhone', linkKind: 'room' }).ok, true);
  assert.equal(gate.request({ peerId: 'iphone-device-2', peerName: 'iPhone2', linkKind: 'room' }).ok, false);
});
await check('approved pairing mints a record the iPhone accepts only if requested', () => {
  const gate = P.createIphonePairingGate();
  gate.request({ peerId: 'iphone-device-1', peerName: 'iPhone', linkKind: 'room' });
  const approved = gate.approve('iphone-device-1');
  assert.equal(approved.peerName, 'iPhone');
  const record = P.makePairingRecord(approved.peerId, approved.peerName, P.randomHex(32));
  assert.ok(record);
  assert.equal(P.shouldAcceptIphonePairRecord(true, record, 'iphone-device-1'), true);
  assert.equal(P.shouldAcceptIphonePairRecord(false, record, 'iphone-device-1'), false); // unsolicited
  assert.equal(P.shouldAcceptIphonePairRecord(true, { ...record, pairId: '0'.repeat(32) }, 'iphone-device-1'), false);
  // Record naming a different device than the one on screen: refused.
  assert.equal(P.shouldAcceptIphonePairRecord(true, record, 'someone-else-99'), false);
  assert.equal(P.shouldAcceptIphonePairRecord(true, record, null), false);
});

/* ---- PC<->PC native-pair acceptance (guest side) ---- */
await check('native-pair: accepted only room + self-confirmed + hello peer + valid secret/pairId', () => {
  const secret = 'ef'.repeat(32);
  const msg = { t: 'native-pair', deviceId: 'pc-host-0001', name: '相手PC', secret, pairId: P.pairIdFromSecret(secret) };
  const base = { linkKind: 'room', role: 'guest', selfConfirmed: true, peerHelloId: 'pc-host-0001', msg };
  const rec = P.acceptNativePairRecord(base);
  assert.deepEqual(rec, { peerId: 'pc-host-0001', peerName: '相手PC', secret, pairId: msg.pairId });
  // Before the local user confirms the verification code: discarded.
  assert.equal(P.acceptNativePairRecord({ ...base, selfConfirmed: false }), null);
  assert.equal(P.acceptNativePairRecord({ ...base, selfConfirmed: undefined }), null);
  // Saved links can never deliver a first-pairing record.
  assert.equal(P.acceptNativePairRecord({ ...base, linkKind: 'paired' }), null);
  assert.equal(P.acceptNativePairRecord({ ...base, linkKind: 'iphone' }), null);
  // deviceId must match the hello peer; no hello yet -> refused.
  assert.equal(P.acceptNativePairRecord({ ...base, msg: { ...msg, deviceId: 'pc-evil-9999' } }), null);
  assert.equal(P.acceptNativePairRecord({ ...base, peerHelloId: null }), null);
  // Host role / no flow -> refused.
  assert.equal(P.acceptNativePairRecord({ ...base, role: 'host' }), null);
  assert.equal(P.acceptNativePairRecord({ ...base, role: undefined }), null);
  // secret/pairId inconsistency or weak secret -> refused.
  assert.equal(P.acceptNativePairRecord({ ...base, msg: { ...msg, pairId: '0'.repeat(32) } }), null);
  assert.equal(P.acceptNativePairRecord({ ...base, msg: { ...msg, secret: 'short', pairId: P.pairIdFromSecret('short') } }), null);
  assert.equal(P.acceptNativePairRecord(null), null);
});

/* ---- PairConnector QR-less reconnect (fake MQTT broker + fake WebRTC) ---- */
const brokerSubs = new Map(); // topic -> Set(ws)
class FakeWS {
  constructor(url) {
    this.url = url; this.readyState = 0; this.binaryType = 'arraybuffer';
    setTimeout(() => { this.readyState = 1; this.onopen && this.onopen(); }, 2);
  }
  send(data) {
    const bytes = new Uint8Array(data);
    const { packets } = P.mqttParsePackets(bytes);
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
        for (const t of topics) {
          if (!brokerSubs.has(t)) brokerSubs.set(t, new Set());
          brokerSubs.get(t).add(this);
        }
      } else if (pkt.type === 3) {
        const targets = brokerSubs.get(pkt.topic) || new Set();
        for (const ws of targets) {
          setTimeout(() => ws.onmessage && ws.onmessage({ data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) }), 1);
        }
      }
    }
  }
  close() {
    this.readyState = 3;
    for (const set of brokerSubs.values()) set.delete(this);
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
    this.connectionState = 'new'; this.dc = null;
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
  close() {}
}
globalThis.WebSocket = FakeWS;
globalThis.RTCPeerConnection = FakePC;
const S = require('../src/signaling.js');

await check('PairConnector: PC and remembered iPhone reconnect without QR', async () => {
  const secret = P.randomHex(32);
  const pcRecord = P.makePairingRecord('iphone-device-1', 'iPhone', secret);
  const iphoneRecord = P.makePairingRecord('pc-edit-0001', '編集PC', secret);
  assert.equal(pcRecord.pairId, iphoneRecord.pairId);
  const seen = { pc: null, iphone: null };
  const pcConn = new S.PairConnector(
    { deviceId: 'pc-edit-0001', deviceName: '編集PC', pairing: pcRecord },
    { onLink: link => { seen.pc = link; } });
  const iphoneConn = new S.PairConnector(
    { deviceId: 'iphone-device-1', deviceName: 'iPhone', pairing: iphoneRecord },
    { onLink: link => { seen.iphone = link; } });
  pcConn.start();
  iphoneConn.start();
  for (let i = 0; i < 100 && !(seen.pc && seen.iphone); i++) await sleep(100);
  assert.ok(seen.pc && seen.pc.open, 'PC side link open');
  assert.ok(seen.iphone && seen.iphone.open, 'iPhone side link open');
  // Hello exchange over the reconnected channel.
  const got = new Promise(resolve => { seen.pc.hooks.onMessage = data => resolve(JSON.parse(data)); });
  seen.iphone.send(JSON.stringify({ t: 'iphone-hello', deviceId: 'iphone-device-1', name: 'iPhone' }));
  const hello = await got;
  assert.equal(P.savedLinkHelloOk(pcRecord, hello.deviceId), true);
  pcConn.stop();
  iphoneConn.stop();
  await sleep(50);
});

await check('PairConnector: wrong secret never meets (different topics)', async () => {
  const recA = P.makePairingRecord('iphone-device-1', 'iPhone', P.randomHex(32));
  const recB = P.makePairingRecord('pc-edit-0001', '編集PC', P.randomHex(32));
  assert.notEqual(recA.pairId, recB.pairId);
  let linked = false;
  const a = new S.PairConnector({ deviceId: 'pc-edit-0001', deviceName: '編集PC', pairing: recA },
    { onLink: () => { linked = true; } });
  const b = new S.PairConnector({ deviceId: 'iphone-device-1', deviceName: 'iPhone', pairing: recB },
    { onLink: () => { linked = true; } });
  a.start(); b.start();
  await sleep(1200);
  assert.equal(linked, false);
  a.stop(); b.stop();
  await sleep(50);
});

/* ---- cap: 9th record refused, never silently evicted ---- */
await check('pairing cap: 9th new peer refused, replace at cap allowed', () => {
  let list = [];
  for (let i = 0; i < 8; i++) {
    const r = P.tryUpsertPairing(list, P.makePairingRecord('peer-device-' + i, '相手' + i, secret1));
    assert.equal(r.ok, true);
    list = r.list;
  }
  assert.equal(list.length, 8);
  const ninth = P.tryUpsertPairing(list, P.makePairingRecord('peer-device-9', '9台目', secret2));
  assert.equal(ninth.ok, false);
  assert.equal(ninth.reason, 'full');
  assert.equal(ninth.list.length, 8);
  assert.ok(P.findPairing(ninth.list, 'peer-device-0'), 'oldest not evicted');
  assert.equal(P.findPairing(ninth.list, 'peer-device-9'), null);
  assert.equal(P.pairingListFull(list, 'peer-device-9'), true);
  assert.equal(P.pairingListFull(list, 'peer-device-0'), false);
  const replaced = P.tryUpsertPairing(list, P.makePairingRecord('peer-device-0', '相手0改', secret2));
  assert.equal(replaced.ok, true);
  assert.equal(replaced.list.length, 8);
  // upsertPairing compat wrapper also refuses instead of evicting.
  assert.equal(P.upsertPairing(list, P.makePairingRecord('peer-device-9', '9台目', secret2)).length, 8);
});

/* ---- drop destination ---- */
await check('drop target: paired PC wins, single iPhone ok, several refused', () => {
  assert.deepEqual(P.dropTargetDecision({ hasPcPairing: true, roomReady: false, iphoneKeys: ['iphone:a', 'iphone:b'] }),
    { target: 'paired', ambiguous: false });
  assert.deepEqual(P.dropTargetDecision({ hasPcPairing: false, roomReady: true, iphoneKeys: ['iphone:a', 'iphone:b'] }),
    { target: 'room', ambiguous: false });
  assert.deepEqual(P.dropTargetDecision({ hasPcPairing: false, roomReady: false, iphoneKeys: ['iphone:a'] }),
    { target: 'iphone:a', ambiguous: false });
  assert.deepEqual(P.dropTargetDecision({ hasPcPairing: false, roomReady: false, iphoneKeys: ['iphone:a', 'iphone:b'] }),
    { target: null, ambiguous: true });
  assert.deepEqual(P.dropTargetDecision({ hasPcPairing: false, roomReady: false, iphoneKeys: [] }),
    { target: 'paired', ambiguous: false });
});

/* ---- unpair propagation gate ---- */
await check('unpair only honoured on the authenticated saved link', () => {
  const base = { linkKind: 'iphone', authenticated: true, entryPeerId: 'iphone-device-1', msgDeviceId: 'iphone-device-1' };
  assert.equal(P.unpairMessageOk(base), true);
  assert.equal(P.unpairMessageOk({ ...base, linkKind: 'room' }), false);
  assert.equal(P.unpairMessageOk({ ...base, authenticated: false }), false);
  assert.equal(P.unpairMessageOk({ ...base, msgDeviceId: 'someone-else-99' }), false);
  assert.equal(P.unpairMessageOk({ ...base, msgDeviceId: undefined }), false);
});

/* ---- secret possession proofs (impersonation) ---- */
await check('presence proof: spoofed id / wrong secret / stale / missing proof rejected', () => {
  const rec = P.makePairingRecord('iphone-device-1', 'iPhone', secret1);
  const now = Date.now();
  const good = { deviceId: 'iphone-device-1', ts: now, auth: P.presenceProof(secret1, 'iphone-device-1', now) };
  assert.equal(P.presenceMessageOk(rec, good, now), true);
  assert.equal(P.presenceMessageOk(rec, { deviceId: 'iphone-device-1', ts: now }, now), false); // no proof
  assert.equal(P.presenceMessageOk(rec, { ...good, auth: P.presenceProof(secret2, 'iphone-device-1', now) }, now), false); // wrong secret
  assert.equal(P.presenceMessageOk(rec, { ...good, deviceId: 'someone-else-99' }, now), false); // spoofed id
  const old = now - P.AUTH_PRESENCE_WINDOW_MS - 1000;
  assert.equal(P.presenceMessageOk(rec, { deviceId: 'iphone-device-1', ts: old, auth: P.presenceProof(secret1, 'iphone-device-1', old) }, now), false); // replayed old
});
await check('offer/answer proofs: wrong secret, spoofed answer id, missing proof rejected', () => {
  const offerSdp = fakeSdp(101, 'x-offer:101:1');
  const answerSdp = fakeSdp(102, 'x-answer-for:101');
  const offer = { kind: 'offer', id: 'sess1', senderId: 'pc-edit-0001', recipientId: 'iphone-device-1', senderSdp: offerSdp };
  assert.equal(P.signalAuthOk(secret1, { ...offer, auth: P.signalAuth(secret1, offer) }), true);
  assert.equal(P.signalAuthOk(secret1, { ...offer, auth: P.signalAuth(secret2, offer) }), false);
  assert.equal(P.signalAuthOk(secret1, { ...offer, auth: undefined }), false);
  assert.equal(P.signalAuthOk(secret1, { ...offer, senderId: 'someone-else-99', auth: P.signalAuth(secret1, offer) }), false);
  const answer = { kind: 'answer', id: 'sess1', senderId: 'iphone-device-1', recipientId: 'pc-edit-0001', senderSdp: answerSdp, recipientSdp: offerSdp };
  assert.equal(P.signalAuthOk(secret1, { ...answer, auth: P.signalAuth(secret1, answer) }), true);
  // Attacker copies the real peer id but has no secret.
  assert.equal(P.signalAuthOk(secret1, { ...answer, auth: P.signalAuth(secret2, answer) }), false);
  assert.equal(P.signalAuthOk(secret1, { ...answer }), false);
  // Proof bound to a different session / fingerprint does not transfer.
  assert.equal(P.signalAuthOk(secret1, { ...answer, id: 'sess2', auth: P.signalAuth(secret1, answer) }), false);
  assert.equal(P.signalAuthOk(secret1, { ...answer, senderSdp: fakeSdp(999, 'x'), auth: P.signalAuth(secret1, answer) }), false);
});
await check('hello challenge-response: wrong secret, replay, MITM fingerprints rejected', () => {
  const pcSdp = fakeSdp(201, 'x');
  const iphoneSdp = fakeSdp(202, 'x');
  const challenge = 'cd'.repeat(16);
  const fields = { senderId: 'iphone-device-1', recipientId: 'pc-edit-0001', senderSdp: iphoneSdp, recipientSdp: pcSdp, challenge };
  const proof = P.helloAuth(secret1, fields);
  assert.equal(P.helloAuthOk(secret1, { ...fields, proof }), true);
  assert.equal(P.helloAuthOk(secret1, { ...fields, proof: P.helloAuth(secret2, fields) }), false); // wrong secret
  assert.equal(P.helloAuthOk(secret1, { ...fields, proof: undefined }), false); // no proof
  assert.equal(P.helloAuthOk(secret1, { ...fields, challenge: 'ef'.repeat(16), proof }), false); // replay vs fresh challenge
  // MITM terminating two channels: fingerprints differ on the victim side.
  assert.equal(P.helloAuthOk(secret1, { ...fields, senderSdp: fakeSdp(999, 'x'), proof }), false);
  assert.equal(P.helloAuthOk(secret1, { ...fields, recipientSdp: fakeSdp(998, 'x'), proof }), false);
  // Reflection: proof for the opposite direction does not verify.
  const reflected = P.helloAuth(secret1, { senderId: 'pc-edit-0001', recipientId: 'iphone-device-1', senderSdp: pcSdp, recipientSdp: iphoneSdp, challenge });
  assert.equal(P.helloAuthOk(secret1, { ...fields, proof: reflected }), false);
});

await check('PairConnector: spoofed presence (right id, wrong secret) never links', async () => {
  brokerSubs.clear(); offers.clear();
  const secret = P.randomHex(32);
  const victimRecord = P.makePairingRecord('aaaa-peer-0001', '相手', secret);
  // Attacker learned the pairId + peer id from public MQTT but not the secret.
  const attackerRecord = { peerId: 'zzzz-victim-01', peerName: '被害者', secret: P.randomHex(32), pairId: victimRecord.pairId };
  let linked = false;
  let online = false;
  const victim = new S.PairConnector(
    { deviceId: 'zzzz-victim-01', deviceName: '被害者', pairing: victimRecord },
    { onLink: () => { linked = true; }, onPresence: on => { if (on) online = true; } });
  const attacker = new S.PairConnector(
    { deviceId: 'aaaa-peer-0001', deviceName: '相手', pairing: attackerRecord },
    { onLink: () => { linked = true; } });
  victim.start(); attacker.start();
  await sleep(1500);
  assert.equal(linked, false);
  assert.equal(online, false, 'spoofed presence not shown online');
  victim.stop(); attacker.stop();
  await sleep(50);
});

await check('PairConnector: spoofed answer (right id, no proof) ignored, real peer still links', async () => {
  brokerSubs.clear(); offers.clear();
  const secret = P.randomHex(32);
  const victimRecord = P.makePairingRecord('zzzz-peer-0001', '相手', secret);
  const peerRecord = P.makePairingRecord('aaaa-victim-01', '被害者', secret);
  let victimLink = null;
  const victim = new S.PairConnector(
    { deviceId: 'aaaa-victim-01', deviceName: '被害者', pairing: victimRecord },
    { onLink: link => { victimLink = link; } });
  victim.start();
  // Raw attacker: publish a presence with a forged proof is rejected, so
  // instead wait for the victim to offer after a legit-looking trigger:
  // publish presence signed with the WRONG secret and confirm no offer,
  // then inject a spoofed answer once the real peer triggers an offer.
  const topics = P.pairTopics(victimRecord.pairId);
  const raw = new FakeWS(P.BROKERS[0]);
  await sleep(50);
  raw.send(P.mqttBuildConnect('attacker'));
  await sleep(50);
  const seenOffers = [];
  const origOnMessage = raw.onmessage;
  raw.onmessage = ev => {
    const { packets } = P.mqttParsePackets(new Uint8Array(ev.data));
    for (const pkt of packets) if (pkt.type === 3 && pkt.topic === topics.offer) seenOffers.push(pkt.payload);
    if (origOnMessage) origOnMessage(ev);
  };
  raw.send(P.mqttBuildSubscribe(1, [topics.offer]));
  const ts = Date.now();
  raw.send(P.mqttBuildPublish(topics.presence, JSON.stringify({
    deviceId: 'zzzz-peer-0001', name: '相手', ts,
    auth: P.presenceProof(P.randomHex(32), 'zzzz-peer-0001', ts)
  })));
  await sleep(700);
  assert.equal(seenOffers.length, 0, 'forged presence does not trigger an offer');
  // Real peer arrives; victim offers; attacker races a spoofed answer.
  let peerLink = null;
  const peer = new S.PairConnector(
    { deviceId: 'zzzz-peer-0001', deviceName: '相手', pairing: peerRecord },
    { onLink: link => { peerLink = link; } });
  peer.start();
  for (let i = 0; i < 50 && !seenOffers.length; i++) await sleep(100);
  assert.ok(seenOffers.length >= 1, 'victim offered to the real peer');
  const offerPayload = await P.decodePayload(seenOffers[0]);
  const spoofAnswer = await P.encodePayload({
    v: 1, kind: 'answer', id: offerPayload.id,
    sdp: fakeSdp(777, 'x-answer-for:1'), deviceId: 'zzzz-peer-0001', auth: '00'.repeat(32)
  });
  raw.send(P.mqttBuildPublish(topics.answer, spoofAnswer));
  for (let i = 0; i < 100 && !(victimLink && peerLink); i++) await sleep(100);
  assert.ok(victimLink && victimLink.open, 'real peer link opens despite spoofed answer');
  assert.ok(peerLink && peerLink.open);
  raw.close();
  victim.stop(); peer.stop();
  await sleep(50);
});

console.log(passed + ' checks passed');
if (process.exitCode) process.exit(process.exitCode);
