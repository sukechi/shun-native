/* Linux-runnable protocol tests for the native companion.
   Run: node tests/protocol.test.mjs */
import { createRequire } from 'node:module';
import assert from 'node:assert';

const require = createRequire(import.meta.url);
const P = require('../src/protocol.js');

let passed = 0;
function check(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => { passed++; console.log('ok -', name); })
    .catch(e => { console.error('FAIL -', name, e); process.exitCode = 1; });
}

await check('mqtt publish roundtrip', () => {
  const pkt = P.mqttBuildPublish('shun/ABC123/ctrl', '{"t":"join"}');
  const { packets, rest } = P.mqttParsePackets(pkt);
  assert.equal(rest.length, 0);
  assert.equal(packets.length, 1);
  assert.equal(packets[0].topic, 'shun/ABC123/ctrl');
  assert.equal(packets[0].payload, '{"t":"join"}');
});

await check('mqtt connect/subscribe packets parse', () => {
  const conn = P.mqttBuildConnect('shun-test');
  assert.equal(conn[0] >> 4, 1);
  const sub = P.mqttBuildSubscribe(7, ['a/b', 'c/d']);
  assert.equal(sub[0] >> 4, 8);
});

await check('SHUN1 payload roundtrip (raw + gzip paths)', async () => {
  const obj = { v: 1, kind: 'offer', id: 'abcd1234', sdp: 'v=0\r\na=fingerprint:sha-256 AA:BB\r\n' + 'x'.repeat(500) };
  const code = await P.encodePayload(obj);
  assert.match(code, /^SHUN1\.[gr]\./);
  const back = await P.decodePayload(code);
  assert.deepEqual(back, obj);
});

await check('payload caps reject oversized input', async () => {
  await assert.rejects(() => P.decodePayload('SHUN1.r.' + 'A'.repeat(600 * 1024)), /大きすぎます/);
  await assert.rejects(() => P.decodePayload('not-a-code'), /形式が違います/);
});

await check('validateMeta accepts web-app meta and rejects bad input', () => {
  const good = P.validateMeta({ t: 'meta', id: 'x1', name: '素材.mov', size: 123, type: 'video/quicktime', sha256: 'a'.repeat(64) });
  assert.equal(good.size, 123);
  assert.equal(good.sha256, 'a'.repeat(64));
  assert.equal(P.validateMeta({ t: 'meta', id: 'x', name: 'a', size: -1 }), null);
  assert.equal(P.validateMeta({ t: 'meta', id: 'x', name: 'a', size: 1.5 }), null);
  assert.equal(P.validateMeta({ t: 'meta', id: 'x', name: '', size: 1 }), null);
  const badHash = P.validateMeta({ t: 'meta', id: 'x', name: 'a', size: 1, sha256: 'zz' });
  assert.equal(badHash.sha256, '');
});

await check('validateMeta sync descriptor path safety', () => {
  const ok = P.validateMeta({ t: 'meta', id: 'x', name: 'a.mov', size: 1, sync: { p: '素材/a.mov', m: 1, k: 'file' } });
  assert.equal(ok.sync.p, '素材/a.mov');
  assert.equal(P.validateMeta({ t: 'meta', id: 'x', name: 'a.mov', size: 1, sync: { p: '../escape.mov', m: 1, k: 'file' } }), null);
  assert.equal(P.validateMeta({ t: 'meta', id: 'x', name: 'a.mov', size: 1, sync: { p: 'a\\b.mov', m: 1, k: 'file' } }), null);
});

await check('sanitizeFileName blocks traversal and reserved names', () => {
  assert.equal(P.sanitizeFileName('../evil.mov'), '.._evil.mov'); // separator removed: safe plain filename
  assert.equal(P.sanitizeFileName('a/b\\c:d.mov'), 'a_b_c_d.mov');
  assert.equal(P.sanitizeFileName('CON.mov'), '_CON.mov');
  assert.equal(P.sanitizeFileName('...'), 'file');
});

await check('sha256 pure JS matches known vector', () => {
  const h = P.createSha256();
  h.update(new TextEncoder().encode('abc'));
  assert.equal(h.digestHex(), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(P.sha256OfChunks([new TextEncoder().encode('a'), new TextEncoder().encode('bc')]), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

await check('chunkPlan covers size exactly', () => {
  assert.deepEqual(P.chunkPlan(0), [{ offset: 0, length: 0 }]);
  const plan = P.chunkPlan(40000);
  assert.equal(plan.reduce((s, c) => s + c.length, 0), 40000);
  assert.equal(plan[0].length, P.CHUNK_SIZE);
  assert.equal(plan[plan.length - 1].offset + plan[plan.length - 1].length, 40000);
});

await check('room code + topics match web app', () => {
  const code = P.makeRoomCode();
  assert.match(code, /^[A-Z0-9]{6}$/);
  assert.equal(P.normalizeRoomCode(' ab-c123 '), 'ABC123');
  assert.equal(P.normalizeRoomCode('short'), null);
  const t = P.roomTopics('ABC123');
  assert.equal(t.offer, 'shun/ABC123/offer');
  assert.equal(t.ctrl, 'shun/ABC123/ctrl');
});

await check('pairing derivations are stable and symmetric', () => {
  const secret = 'ab'.repeat(32);
  const id1 = P.pairIdFromSecret(secret);
  assert.equal(id1, P.pairIdFromSecret(secret));
  assert.equal(id1.length, 32);
  assert.notEqual(id1, P.pairIdFromSecret('cd'.repeat(32)));
  assert.equal(P.isOfferer('aaa', 'bbb'), true);
  assert.equal(P.isOfferer('bbb', 'aaa'), false);
  const t = P.pairTopics(id1);
  assert.equal(t.presence, 'shun-pair/' + id1 + '/presence');
});

await check('verification code is symmetric and 10 digits', () => {
  const sdpA = 'v=0\r\na=fingerprint:sha-256 11:22:33:44\r\n';
  const sdpB = 'v=0\r\na=fingerprint:sha-256 AA:BB:CC:DD\r\n';
  const c1 = P.verificationCode(sdpA, sdpB);
  const c2 = P.verificationCode(sdpB, sdpA);
  assert.match(c1, /^[0-9]{10}$/);
  assert.equal(c1, c2);
  assert.equal(P.verificationCode('no fingerprint', sdpB), '');
  assert.equal(P.parseFingerprint(sdpA), '11223344');
});

await check('presence freshness window', () => {
  const now = 1000000;
  assert.equal(P.isPresenceFresh(now - 1000, now), true);
  assert.equal(P.isPresenceFresh(now - 60000, now), false);
  assert.equal(P.isPresenceFresh(now + 5000, now), false);
});

await check('interop constants match web app', () => {
  assert.equal(P.CHUNK_SIZE, 16384);
  assert.equal(P.ROOM_TTL_MS, 5 * 60 * 1000);
  assert.ok(P.BROKERS.includes('wss://broker.emqx.io:8084/mqtt'));
  assert.ok(JSON.stringify(P.ICE_CONFIG).includes('openrelay.metered.ca'));
});

console.log(passed + ' checks passed');
if (process.exitCode) process.exit(process.exitCode);
