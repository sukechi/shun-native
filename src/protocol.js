/* Shun Transfer shared protocol (native companion).
   Pure protocol logic extracted from the web app (~/workspace/shun-transfer/index.html)
   so the native app and the PWA speak the identical wire protocol:
   MQTT room signaling, SHUN1 payloads, meta/chunk/done/ack transfer,
   SHA-256 verification, receive safety caps, room lock semantics. */

const PAYLOAD_MAX_INPUT_CHARS = 512 * 1024;

const PAYLOAD_MAX_BYTES = 1024 * 1024;

function bytesToB64url(bytes) {
  let bin = '';
  const CH = 0x8000;
  for (let i = 0; i < bytes.length; i += CH) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64urlToBytes(str) {
  let b64 = str.replace(/-/g, '+').replace(/_/g, '/');
  while (b64.length % 4) b64 += '=';
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function gzipCompress(bytes) {
  if (typeof CompressionStream === 'undefined') return null;
  const cs = new CompressionStream('gzip');
  const stream = new Blob([bytes]).stream().pipeThrough(cs);
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function gzipDecompress(bytes, maxBytes) {
  const ds = new DecompressionStream('gzip');
  const stream = new Blob([bytes]).stream().pipeThrough(ds);
  const reader = stream.getReader();
  const parts = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (maxBytes && total > maxBytes) {
      try { await reader.cancel(); } catch (e) {}
      throw new Error('接続コードが大きすぎます（上限を超えました）');
    }
    parts.push(value);
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}

async function encodePayload(obj) {
  const raw = new TextEncoder().encode(JSON.stringify(obj));
  const gz = await gzipCompress(raw);
  if (gz && gz.length < raw.length) return 'SHUN1.g.' + bytesToB64url(gz);
  return 'SHUN1.r.' + bytesToB64url(raw);
}

async function decodePayload(str) {
  const s = String(str).trim();
  if (s.length > PAYLOAD_MAX_INPUT_CHARS) throw new Error('接続コードが大きすぎます（上限を超えました）');
  const m = s.match(/^SHUN1\.([gr])\.([A-Za-z0-9_-]+)$/);
  if (!m) throw new Error('コードの形式が違います');
  let bytes = b64urlToBytes(m[2]);
  if (bytes.length > PAYLOAD_MAX_BYTES) throw new Error('接続コードが大きすぎます（上限を超えました）');
  if (m[1] === 'g') bytes = await gzipDecompress(bytes, PAYLOAD_MAX_BYTES);
  return JSON.parse(new TextDecoder().decode(bytes));
}

function splitChunks(u8, size) {
  const out = [];
  for (let i = 0; i < u8.length; i += size) out.push(u8.subarray(i, Math.min(u8.length, i + size)));
  if (u8.length === 0) out.push(new Uint8Array(0));
  return out;
}

function joinChunks(chunks) {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.length; }
  return out;
}

function formatBytes(n) {
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  if (n < 1024 * 1024 * 1024) return (n / 1048576).toFixed(1) + ' MB';
  return (n / 1073741824).toFixed(2) + ' GB';
}

function formatSpeed(bytesPerSec) {
  if (!isFinite(bytesPerSec) || bytesPerSec <= 0) return '';
  return formatBytes(Math.round(bytesPerSec)) + '/s';
}

const SYNC_TEMP_SUFFIX = '.shun-part';
function syncValidateRelPath(p) {
  if (typeof p !== 'string' || !p || p.length > 1024) return false;
  if (p.indexOf('\\') >= 0 || p.charAt(0) === '/' || p.charAt(p.length - 1) === '/') return false;
  if (p.endsWith(SYNC_TEMP_SUFFIX)) return false;
  const segs = p.split('/');
  if (segs.length > 20) return false;
  for (const seg of segs) {
    if (!seg || seg === '.' || seg === '..') return false;
    if (seg !== sanitizeFileName(seg)) return false;
  }
  return true;
}

function sanitizeFileName(name) {
  // Bidi controls (U+202E etc.) are replaced too: they make
  // "photo<RLO>gpj.exe" display as a .jpg.
  let n = String(name == null ? '' : name).replace(/[\/\\:*?"<>|\u0000-\u001f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '_').trim();
  n = n.replace(/[. ]+$/, '');
  if (!n || n === '.' || n === '..') n = 'file';
  const stem = n.split('.')[0].toUpperCase();
  if (/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/.test(stem)) n = '_' + n;
  if (n.length > 200) {
    const dot = n.lastIndexOf('.');
    if (dot > 0 && n.length - dot <= 20) n = n.slice(0, 200 - (n.length - dot)) + n.slice(dot);
    else n = n.slice(0, 200);
  }
  return n;
}

function validateMeta(msg) {
  if (!msg || typeof msg !== 'object') return null;
  const size = msg.size;
  if (typeof size !== 'number' || !Number.isFinite(size) || size < 0 || Math.floor(size) !== size) return null;
  const name = typeof msg.name === 'string' ? msg.name.slice(0, 1024) : '';
  if (!name) return null;
  const id = typeof msg.id === 'string' ? msg.id.slice(0, 128) : '';
  const type = typeof msg.type === 'string' ? msg.type.slice(0, 256) : '';
  const sha256 = (typeof msg.sha256 === 'string' && /^[0-9a-fA-F]{64}$/.test(msg.sha256)) ? msg.sha256 : '';
  const out = { t: 'meta', id, name, size, type, sha256 };
  // Folder-sync transfers carry a sync descriptor. Validate it strictly:
  // the relative path must stay inside the sync folder.
  if (msg.sync && typeof msg.sync === 'object') {
    const p = typeof msg.sync.p === 'string' ? msg.sync.p.slice(0, 1024) : '';
    const m = (typeof msg.sync.m === 'number' && Number.isFinite(msg.sync.m) && msg.sync.m >= 0) ? msg.sync.m : 0;
    const k = (msg.sync.k === 'canonical' || msg.sync.k === 'conflict-copy') ? msg.sync.k : 'file';
    const cp = typeof msg.sync.cp === 'string' ? msg.sync.cp.slice(0, 1024) : '';
    if (!syncValidateRelPath(p)) return null;
    if (cp && !syncValidateRelPath(cp)) return null;
    out.sync = { p, m, k, cp };
  }
  return out;
}

function splitNameExt(name) {
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return { base: name, ext: '' };
  return { base: name.slice(0, dot), ext: name.slice(dot) };
}

function candidateName(name, i) {
  if (i === 0) return name;
  const parts = splitNameExt(name);
  return parts.base + ' (' + i + ')' + parts.ext;
}

const ROOM_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function makeId() {
  const a = new Uint8Array(4);
  (typeof crypto !== 'undefined' && crypto.getRandomValues) ? crypto.getRandomValues(a) : a.forEach((_, i) => a[i] = Math.floor(Math.random() * 256));
  return Array.from(a, b => b.toString(16).padStart(2, '0')).join('');
}

function makeRoomCode() {
  const a = new Uint8Array(6);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) crypto.getRandomValues(a);
  else a.forEach((_, i) => a[i] = Math.floor(Math.random() * 256));
  return Array.from(a, b => ROOM_ALPHABET[b % ROOM_ALPHABET.length]).join('');
}

function normalizeRoomCode(s) {
  const c = String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  return /^[A-Z0-9]{6}$/.test(c) ? c : null;
}

function roomTopics(room) {
  return {
    offer: 'shun/' + room + '/offer',
    answer: 'shun/' + room + '/answer',
    iceSender: 'shun/' + room + '/ice-sender',
    iceReceiver: 'shun/' + room + '/ice-receiver',
    ctrl: 'shun/' + room + '/ctrl'
  };
}

function mqttEncodeVarint(n) {
  const out = [];
  do { let b = n % 128; n = Math.floor(n / 128); if (n > 0) b |= 0x80; out.push(b); } while (n > 0);
  return out;
}

function mqttDecodeVarint(bytes, offset) {
  let value = 0, mult = 1, i = offset;
  while (true) {
    if (i >= bytes.length) return null;
    const b = bytes[i++];
    value += (b & 0x7f) * mult;
    if ((b & 0x80) === 0) break;
    mult *= 128;
    if (mult > 128 * 128 * 128) return null;
  }
  return { value, next: i };
}

function mqttUtf8(str) {
  const enc = new TextEncoder().encode(str);
  const out = new Uint8Array(2 + enc.length);
  out[0] = (enc.length >> 8) & 0xff; out[1] = enc.length & 0xff;
  out.set(enc, 2);
  return out;
}

function mqttPacket(typeByte, body) {
  const head = [typeByte].concat(mqttEncodeVarint(body.length));
  const out = new Uint8Array(head.length + body.length);
  out.set(head, 0); out.set(body, head.length);
  return out;
}

function mqttBuildConnect(clientId) {
  const proto = mqttUtf8('MQTT');
  const cid = mqttUtf8(clientId);
  const body = new Uint8Array(proto.length + 4 + cid.length);
  body.set(proto, 0);
  body[proto.length] = 4;        // protocol level 3.1.1
  body[proto.length + 1] = 0x02; // clean session
  body[proto.length + 2] = 0;    // keepalive 60s
  body[proto.length + 3] = 60;
  body.set(cid, proto.length + 4);
  return mqttPacket(0x10, body);
}

function mqttBuildSubscribe(packetId, topics) {
  let bodyLen = 2;
  const parts = topics.map(t => mqttUtf8(t));
  for (const p of parts) bodyLen += p.length + 1;
  const body = new Uint8Array(bodyLen);
  body[0] = (packetId >> 8) & 0xff; body[1] = packetId & 0xff;
  let off = 2;
  for (const p of parts) { body.set(p, off); off += p.length; body[off++] = 0; }
  return mqttPacket(0x82, body);
}

function mqttBuildPublish(topic, payloadStr) {
  const t = mqttUtf8(topic);
  const p = new TextEncoder().encode(payloadStr);
  const body = new Uint8Array(t.length + p.length);
  body.set(t, 0); body.set(p, t.length);
  return mqttPacket(0x30, body);
}

function mqttBuildPing() { return new Uint8Array([0xc0, 0x00]); }

function mqttBuildDisconnect() { return new Uint8Array([0xe0, 0x00]); }

function mqttParsePackets(bytes) {
  const packets = [];
  let off = 0;
  while (off < bytes.length) {
    const type = bytes[off] >> 4;
    const flags = bytes[off] & 0x0f;
    const v = mqttDecodeVarint(bytes, off + 1);
    if (!v) break;
    const bodyStart = v.next;
    const bodyEnd = bodyStart + v.value;
    if (bodyEnd > bytes.length) break;
    const body = bytes.subarray(bodyStart, bodyEnd);
    const pkt = { type, flags, body };
    if (type === 3) { // PUBLISH
      const tlen = (body[0] << 8) | body[1];
      pkt.topic = new TextDecoder().decode(body.subarray(2, 2 + tlen));
      let poff = 2 + tlen;
      const qos = (flags >> 1) & 0x3;
      if (qos > 0) poff += 2;
      pkt.payload = new TextDecoder().decode(body.subarray(poff));
    } else if (type === 2) { // CONNACK
      pkt.returnCode = body.length >= 2 ? body[1] : -1;
    }
    packets.push(pkt);
    off = bodyEnd;
  }
  return { packets, rest: bytes.subarray(off) };
}

const SHA256_K = new Int32Array([
  0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
  0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
  0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
  0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
  0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
  0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
  0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
  0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2
]);

function createSha256() {
  const H = new Int32Array([0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19]);
  const W = new Int32Array(64);
  const block = new Uint8Array(64);
  let blockLen = 0;
  let total = 0;
  function process(bytes, off) {
    for (let i = 0; i < 16; i++) {
      const j = off + i * 4;
      W[i] = (bytes[j] << 24) | (bytes[j + 1] << 16) | (bytes[j + 2] << 8) | bytes[j + 3];
    }
    for (let i = 16; i < 64; i++) {
      const x = W[i - 15], y = W[i - 2];
      const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
      const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
      W[i] = (W[i - 16] + s0 + W[i - 7] + s1) | 0;
    }
    let a = H[0], b = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + SHA256_K[i] + W[i]) | 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) | 0;
      h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
    }
    H[0] = (H[0] + a) | 0; H[1] = (H[1] + b) | 0; H[2] = (H[2] + c) | 0; H[3] = (H[3] + d) | 0;
    H[4] = (H[4] + e) | 0; H[5] = (H[5] + f) | 0; H[6] = (H[6] + g) | 0; H[7] = (H[7] + h) | 0;
  }
  return {
    update(data) {
      if (!data || !data.length) return;
      total += data.length;
      let off = 0;
      if (blockLen > 0) {
        const take = Math.min(64 - blockLen, data.length);
        block.set(data.subarray(0, take), blockLen);
        blockLen += take; off += take;
        if (blockLen === 64) { process(block, 0); blockLen = 0; }
      }
      while (off + 64 <= data.length) { process(data, off); off += 64; }
      if (off < data.length) { block.set(data.subarray(off), 0); blockLen = data.length - off; }
    },
    digestHex() {
      const hi = Math.floor(total / 536870912);
      const lo = (total % 536870912) * 8;
      block[blockLen++] = 0x80;
      if (blockLen > 56) {
        while (blockLen < 64) block[blockLen++] = 0;
        process(block, 0);
        blockLen = 0;
      }
      while (blockLen < 56) block[blockLen++] = 0;
      block[56] = (hi >>> 24) & 255; block[57] = (hi >>> 16) & 255; block[58] = (hi >>> 8) & 255; block[59] = hi & 255;
      block[60] = (lo >>> 24) & 255; block[61] = (lo >>> 16) & 255; block[62] = (lo >>> 8) & 255; block[63] = lo & 255;
      process(block, 0);
      let hex = '';
      for (let i = 0; i < 8; i++) hex += (H[i] >>> 0).toString(16).padStart(8, '0');
      return hex;
    }
  };
}

function bytesToHex(buf) {
  const bytes = new Uint8Array(buf);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) hex += bytes[i].toString(16).padStart(2, '0');
  return hex;
}

function sha256OfChunks(chunks) {
  const hasher = createSha256();
  for (const c of chunks) hasher.update(c);
  return hasher.digestHex();
}

const CHUNK_SIZE = 16384;

/* ---- Transfer speed tuning (v0.2.1) ----
   The wire format is unchanged (meta -> binary -> done -> ack) and the
   receiver is chunk-size independent, so the sender may use larger data
   channel messages up to the peer's SCTP limit. Never exceed that limit:
   an oversized message is dropped / closes the channel on some stacks. */
const SEND_CHUNK_MIN = 16 * 1024;
const SEND_CHUNK_MAX = 256 * 1024;
const SEND_CHUNK_DEFAULT = 64 * 1024; // when sctp.maxMessageSize is unavailable
const SEND_READ_BLOCK_SIZE = 1024 * 1024; // one bridge read per MiB, split locally
const BUFFERED_AMOUNT_LOW = 1024 * 1024; // bufferedAmountLowThreshold
const BUFFERED_AMOUNT_HIGH = 4 * 1024 * 1024; // waitDrain pauses above this
const PROGRESS_INTERVAL_MS = 250;

/* Pick the data-channel message size from RTCSctpTransport.maxMessageSize.
   Unknown / invalid limits fall back to 64KB (safe on every current stack);
   a known limit is honoured even below the usual 16KB floor, because
   exceeding the peer's limit is never safe. Capped at 256KB: beyond that
   SCTP fragmentation gains nothing and one lost packet stalls more data. */
function sendChunkSize(maxMessageSize) {
  if (maxMessageSize === Infinity) return SEND_CHUNK_MAX; // no peer limit
  if (typeof maxMessageSize !== 'number' || !Number.isFinite(maxMessageSize) || maxMessageSize <= 0) {
    return SEND_CHUNK_DEFAULT;
  }
  return Math.min(SEND_CHUNK_MAX, Math.max(1, Math.floor(maxMessageSize)));
}

/* Classify the selected ICE candidate pair from an RTCStatsReport.
   Accepts the report itself (Map-like, values()), an array of stat
   objects, or a plain object of them, so it is unit-testable.
   Returns 'relay' when either selected candidate is a TURN relay,
   'direct' when both selected candidates are known non-relay, and
   'unknown' when the selected pair cannot be determined. */
function routeFromStats(reports) {
  if (!reports) return 'unknown';
  let list;
  try {
    if (typeof reports.values === 'function') list = Array.from(reports.values());
    else if (Array.isArray(reports)) list = reports;
    else list = Object.values(reports);
  } catch (e) { return 'unknown'; }
  const byId = new Map();
  for (const r of list) if (r && r.id) byId.set(r.id, r);
  const pairs = list.filter(r => r && r.type === 'candidate-pair' && r.state === 'succeeded');
  let pair = pairs.find(r => r.selected === true) || pairs.find(r => r.nominated === true) || null;
  if (!pair) {
    // Some stacks only expose the choice on the transport report.
    const transport = list.find(r => r && r.type === 'transport' && r.selectedCandidatePairId);
    if (transport) pair = pairs.find(r => r.id === transport.selectedCandidatePairId) || null;
  }
  if (!pair) return 'unknown';
  const local = byId.get(pair.localCandidateId);
  const remote = byId.get(pair.remoteCandidateId);
  const types = [local, remote].map(c => c && c.candidateType);
  if (types.indexOf('relay') >= 0) return 'relay';
  if (types[0] && types[1]) return 'direct';
  return 'unknown';
}

const ICE_CONFIG = {
  iceServers: [
    { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
    {
      urls: [
        'turns:openrelay.metered.ca:443?transport=tcp',
        'turn:openrelay.metered.ca:443?transport=tcp',
        'turn:openrelay.metered.ca:80',
        'turn:openrelay.metered.ca:443'
      ],
      username: 'openrelayproject',
      credential: 'openrelayproject'
    }
  ],
  iceCandidatePoolSize: 2
};

const BROKERS = [
  'wss://mqtt.eclipseprojects.io:443/mqtt',
  'wss://broker.emqx.io:8084/mqtt',
  'wss://broker.hivemq.com:8884/mqtt',
  'wss://test.mosquitto.org:8081/'
];

function formatEta(sec) {
  if (!isFinite(sec) || sec < 0) return '';
  if (sec < 60) return '残り約' + Math.max(1, Math.ceil(sec)) + '秒';
  if (sec < 3600) return '残り約' + Math.ceil(sec / 60) + '分';
  return '残り約' + (sec / 3600).toFixed(1) + '時間';
}

function progressSuffix(doneBytes, totalBytes, startedAt) {
  const elapsed = (Date.now() - startedAt) / 1000;
  if (elapsed < 1 || doneBytes <= 0) return '';
  const rate = doneBytes / elapsed;
  const eta = totalBytes > doneBytes ? formatEta((totalBytes - doneBytes) / rate) : '';
  const sp = formatSpeed(rate);
  return sp ? '（' + sp + (eta ? '・' + eta : '') + '）' : '';
}

/* ---- Native companion additions (pairing / presence) ---- */
const ROOM_TTL_MS = 5 * 60 * 1000;
const PAIR_PRESENCE_MS = 5000;
const PAIR_PRESENCE_STALE_MS = 20000;
const RECV_WRITE_BATCH = 1024 * 1024;
const ACK_TIMEOUT_MS = 180000;

function randomHex(bytes) {
  const a = new Uint8Array(bytes);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) crypto.getRandomValues(a);
  else a.forEach((_, i) => a[i] = Math.floor(Math.random() * 256));
  return Array.from(a, b => b.toString(16).padStart(2, '0')).join('');
}
function sha256HexOfString(str) {
  const h = createSha256();
  h.update(new TextEncoder().encode(str));
  return h.digestHex();
}
/* Pair room id is derived from the shared pairing secret, so only the two
   paired devices can find the presence/signaling topics. */
function pairIdFromSecret(secret) {
  return sha256HexOfString('shun-pair:' + secret).slice(0, 32);
}
function pairTopics(pairId) {
  return {
    presence: 'shun-pair/' + pairId + '/presence',
    offer: 'shun-pair/' + pairId + '/offer',
    answer: 'shun-pair/' + pairId + '/answer',
    iceOfferer: 'shun-pair/' + pairId + '/ice-offerer',
    iceAnswerer: 'shun-pair/' + pairId + '/ice-answerer',
    ctrl: 'shun-pair/' + pairId + '/ctrl'
  };
}
/* Deterministic offerer choice avoids offer glare between paired peers. */
function isOfferer(myDeviceId, peerDeviceId) {
  return String(myDeviceId) < String(peerDeviceId);
}
function parseFingerprint(sdp) {
  const m = String(sdp || '').match(/a=fingerprint:sha-256\s+([0-9A-Fa-f:]+)/);
  return m ? m[1].replace(/:/g, '').toUpperCase() : '';
}
/* Verification code shown on both screens during first pairing. Both sides
   derive it from the two DTLS fingerprints (sorted, so both agree). */
function verificationCode(localSdp, remoteSdp) {
  const a = parseFingerprint(localSdp);
  const b = parseFingerprint(remoteSdp);
  if (!a || !b) return '';
  const pair = [a, b].sort().join(':');
  const hex = sha256HexOfString('shun-verify:' + pair);
  // 10 digits (~33 bits): with 6 digits a MITM could grind certificates
  // until both legs show the same code. 40 bits of hash fit a double exactly.
  const n = parseInt(hex.slice(0, 10), 16) % 10000000000;
  return String(n).padStart(10, '0');
}
function chunkPlan(size, chunkSize) {
  const cs = chunkSize || CHUNK_SIZE;
  const plan = [];
  if (size === 0) { plan.push({ offset: 0, length: 0 }); return plan; }
  for (let off = 0; off < size; off += cs) plan.push({ offset: off, length: Math.min(cs, size - off) });
  return plan;
}
function isPresenceFresh(ts, now) {
  return typeof ts === 'number' && (now - ts) >= 0 && (now - ts) <= PAIR_PRESENCE_STALE_MS;
}

/* ---- Launch / drop decision ----
   Dropping files on the desktop icon must never pop the window open when
   setup is complete: the resident process queues and sends silently and
   reports via toast/tray. Only an unfinished first-run setup may show the
   window on a drop (there is nowhere to send to yet). A plain launch with
   no paths opens the window as before. Mirrored in Rust (lib.rs). */
function launchDecision(opts) {
  const hasPaths = !!(opts && opts.hasPaths);
  const setupComplete = !!(opts && opts.setupComplete);
  const autostart = !!(opts && opts.autostart);
  if (autostart) return { showWindow: false, queuePaths: hasPaths, reason: 'autostart' };
  if (hasPaths) return { showWindow: !setupComplete, queuePaths: true, reason: setupComplete ? 'drop' : 'drop-setup' };
  return { showWindow: true, queuePaths: false, reason: 'normal' };
}

/* ---- iPhone <-> PC remembered pairing ----
   First contact is the usual one-time QR room. Inside that encrypted data
   channel the iPhone asks to be remembered; the PC user must explicitly
   approve (verification code shown on both screens). Only then does the PC
   mint a long secret and hand it over the data channel (never in a URL/QR).
   Both sides store {peerId, peerName, secret, pairId}; reconnects use the
   secret-derived pair topics + peer-id check, exactly like PC<->PC pairing.
   A room code alone can never create a remembered pairing. */
const PAIRING_MAX_RECORDS = 8;
function isValidPeerId(id) {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(id);
}
function sanitizePairingRecord(rec) {
  if (!rec || typeof rec !== 'object') return null;
  if (!isValidPeerId(rec.peerId)) return null;
  if (typeof rec.secret !== 'string' || !/^[0-9a-f]{64}$/.test(rec.secret)) return null;
  const pairId = pairIdFromSecret(rec.secret);
  if (rec.pairId !== pairId) return null; // record must be self-consistent
  const peerName = String(rec.peerName || '').trim().slice(0, 64) || '相手';
  return { peerId: rec.peerId, peerName, secret: rec.secret, pairId };
}
function makePairingRecord(peerId, peerName, secret) {
  if (typeof secret !== 'string' || !/^[0-9a-f]{64}$/.test(secret)) return null;
  return sanitizePairingRecord({ peerId, peerName, secret, pairId: pairIdFromSecret(secret) });
}
function sanitizePairingList(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const rec of list) {
    const clean = sanitizePairingRecord(rec);
    if (clean && !out.some(r => r.peerId === clean.peerId)) out.push(clean);
    if (out.length >= PAIRING_MAX_RECORDS) break;
  }
  return out;
}
/* Insert or replace (same peerId) a record. A NEW peer beyond the cap is
   refused (reason 'full') instead of silently evicting the oldest record;
   the caller must tell the user to unpair something first. Replacing an
   already-remembered peer always works. */
function tryUpsertPairing(list, rec) {
  const clean = sanitizePairingRecord(rec);
  const base = sanitizePairingList(list);
  if (!clean) return { ok: false, reason: 'invalid', list: base };
  const exists = base.some(r => r.peerId === clean.peerId);
  if (!exists && base.length >= PAIRING_MAX_RECORDS) return { ok: false, reason: 'full', list: base };
  return { ok: true, reason: exists ? 'replaced' : 'added', list: base.filter(r => r.peerId !== clean.peerId).concat([clean]) };
}
function upsertPairing(list, rec) {
  return tryUpsertPairing(list, rec).list;
}
function pairingListFull(list, peerId) {
  const base = sanitizePairingList(list);
  return base.length >= PAIRING_MAX_RECORDS && !base.some(r => r.peerId === peerId);
}
function removePairing(list, peerId) {
  return sanitizePairingList(list).filter(r => r.peerId !== peerId);
}
function findPairing(list, peerId) {
  return sanitizePairingList(list).find(r => r.peerId === peerId) || null;
}
/* A saved-link hello is only trusted when it names the remembered peer. */
function savedLinkHelloOk(record, helloDeviceId) {
  return !!record && isValidPeerId(helloDeviceId) && record.peerId === helloDeviceId;
}
/* PC-side approval gate: a pairing request alone creates nothing. The
   secret may only be minted from the value approve() returns, which
   requires the PC user's explicit approval for that exact peer. Requests
   are only accepted on the one-time QR room link, one at a time. */
function createIphonePairingGate() {
  let pending = null;
  return {
    request(req) {
      if (!req || req.linkKind !== 'room') return { ok: false, reason: 'not-room' };
      if (!isValidPeerId(req.peerId)) return { ok: false, reason: 'bad-id' };
      if (pending) return { ok: false, reason: 'pending' };
      pending = { peerId: req.peerId, peerName: String(req.peerName || 'iPhone').trim().slice(0, 64) || 'iPhone' };
      return { ok: true, pending };
    },
    approve(peerId) {
      if (!pending || pending.peerId !== peerId) return null;
      const approved = pending;
      pending = null;
      return approved;
    },
    reject(peerId) {
      if (pending && (!peerId || pending.peerId === peerId)) pending = null;
    },
    pending() { return pending; }
  };
}
/* iPhone side: only store a pairing record it actually asked for, only a
   self-consistent one, and only when it names the exact PC whose
   native-hello is on screen (displayedPeerId). A record for any other
   device id is ignored, so a second hello / injected record cannot swap
   the remembered PC. */
function shouldAcceptIphonePairRecord(requested, rec, displayedPeerId) {
  const clean = sanitizePairingRecord(rec);
  return !!requested && !!clean && isValidPeerId(displayedPeerId) && clean.peerId === displayedPeerId;
}
/* PC<->PC first pairing, guest side: a native-pair record may only be
   stored when ALL of these hold, otherwise it is discarded (never held
   for later, so an early/injected record cannot take effect once the
   user confirms):
   - it arrived on the one-time room link (never a saved paired/iPhone link)
   - this side is the guest and the local user has already confirmed the
     verification code (selfConfirmed, set only by the confirm button)
   - msg.deviceId is exactly the peer that said native-hello on this flow
   - secret/pairId are self-consistent (sanitizePairingRecord)
   The legitimate host only sends native-pair after receiving the guest's
   confirm, so discarding an early record does not break real pairing. */
function acceptNativePairRecord(o) {
  if (!o || o.linkKind !== 'room' || o.role !== 'guest' || o.selfConfirmed !== true) return null;
  if (!isValidPeerId(o.peerHelloId) || !o.msg || o.msg.deviceId !== o.peerHelloId) return null;
  return sanitizePairingRecord({
    peerId: o.msg.deviceId, peerName: o.msg.name, secret: o.msg.secret, pairId: o.msg.pairId
  });
}

/* ---- Saved-link authentication (secret possession proof) ----
   deviceId, pair topics and offer/answer travel in cleartext on public
   MQTT and deviceId is published in presence, so an id check alone proves
   nothing. Every saved-link signal and the data-channel hello therefore
   carry an HMAC-SHA256 keyed by the pairing secret:
   - presence: HMAC over deviceId + timestamp (freshness window below)
   - offer/answer: HMAC over kind + sessionId + both deviceIds + the
     sender DTLS fingerprint (answer also binds the offer fingerprint)
   - hello challenge-response (both directions): each side sends a fresh
     random challenge in its hello; the peer answers with an HMAC over
     both deviceIds + both DTLS fingerprints + that challenge. Binding
     the fingerprints means a relay/MITM terminating two channels cannot
     forward proofs, and the fresh challenge prevents replay.
   Transfers (queue send, auto-receive, file injection) stay held until
   the peer's hello proof verifies. A peer without a valid proof (wrong
   secret, no proof, spoofed id) never gets to send or receive. */
const AUTH_PRESENCE_WINDOW_MS = 120000;
const AUTH_TIMEOUT_MS = 10000;
function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
  return out;
}
function sha256Bytes(data) {
  const h = createSha256();
  h.update(data);
  return hexToBytes(h.digestHex());
}
function hmacSha256Hex(secret, message) {
  if (typeof secret !== 'string' || !/^[0-9a-f]{64}$/.test(secret)) return '';
  let key = hexToBytes(secret);
  if (key.length > 64) key = sha256Bytes(key);
  const ipad = new Uint8Array(64);
  const opad = new Uint8Array(64);
  for (let i = 0; i < 64; i++) {
    const b = i < key.length ? key[i] : 0;
    ipad[i] = b ^ 0x36;
    opad[i] = b ^ 0x5c;
  }
  const msg = new TextEncoder().encode(String(message));
  const inner = new Uint8Array(64 + msg.length);
  inner.set(ipad, 0); inner.set(msg, 64);
  const innerHash = sha256Bytes(inner);
  const outer = new Uint8Array(64 + innerHash.length);
  outer.set(opad, 0); outer.set(innerHash, 64);
  return bytesToHex(sha256Bytes(outer));
}
function authProof(secret, parts) {
  return hmacSha256Hex(secret, ['shun-auth-v1'].concat(parts.map(x => String(x == null ? '' : x))).join('\n'));
}
function proofEquals(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
function fingerprintOf(sdpOrFp) {
  const fp = parseFingerprint(sdpOrFp);
  if (fp) return fp;
  const raw = String(sdpOrFp || '').replace(/:/g, '').toUpperCase();
  return /^[0-9A-F]{32,}$/.test(raw) ? raw : '';
}
function presenceProof(secret, deviceId, ts) {
  return authProof(secret, ['presence', deviceId, ts]);
}
function presenceMessageOk(record, msg, now) {
  if (!record || !msg || msg.deviceId !== record.peerId) return false;
  if (typeof msg.ts !== 'number' || !isFinite(msg.ts)) return false;
  if (Math.abs((typeof now === 'number' ? now : Date.now()) - msg.ts) > AUTH_PRESENCE_WINDOW_MS) return false;
  return proofEquals(msg.auth, presenceProof(record.secret, msg.deviceId, msg.ts));
}
/* kind: 'offer' | 'answer'. senderSdp/recipientSdp may be SDP text or a
   bare fingerprint. For offers the recipient fingerprint is not known yet
   and is bound later by the answer + hello proofs. */
function signalAuth(secret, o) {
  return authProof(secret, [o.kind, o.id, o.senderId, o.recipientId,
    fingerprintOf(o.senderSdp), fingerprintOf(o.recipientSdp)]);
}
function signalAuthOk(secret, o) {
  if (!o || !fingerprintOf(o.senderSdp)) return false;
  if (o.kind === 'answer' && !fingerprintOf(o.recipientSdp)) return false;
  return proofEquals(o.auth, signalAuth(secret, o));
}
function isValidChallenge(c) {
  return typeof c === 'string' && /^[0-9a-f]{32,64}$/.test(c);
}
/* Prover side: answer the verifier's challenge. Verifier side: same fields
   from its own viewpoint (sender = peer, recipient = me, senderSdp =
   remote SDP, recipientSdp = local SDP, challenge = the one I sent). */
function helloAuth(secret, o) {
  return authProof(secret, ['hello', o.senderId, o.recipientId,
    fingerprintOf(o.senderSdp), fingerprintOf(o.recipientSdp), o.challenge]);
}
function helloAuthOk(secret, o) {
  if (!o || !isValidChallenge(o.challenge)) return false;
  if (!fingerprintOf(o.senderSdp) || !fingerprintOf(o.recipientSdp)) return false;
  return proofEquals(o.proof, helloAuth(secret, o));
}
/* Unpair propagation is only honoured on the authenticated saved link for
   that exact peer. A room link (anyone with the code) or an unauthenticated
   saved link can never delete a pairing. */
function unpairMessageOk(o) {
  return !!o && o.authenticated === true &&
    (o.linkKind === 'iphone' || o.linkKind === 'saved') &&
    isValidPeerId(o.entryPeerId) && o.msgDeviceId === o.entryPeerId;
}
/* Desktop-icon drop destination. A paired PC always wins. Without one, a
   single authenticated iPhone may receive; with several connected the
   drop is refused (ambiguous) so files never go to the wrong phone. */
function dropTargetDecision(o) {
  o = o || {};
  if (o.hasPcPairing) return { target: 'paired', ambiguous: false };
  if (o.roomReady) return { target: 'room', ambiguous: false };
  const keys = Array.isArray(o.iphoneKeys) ? o.iphoneKeys : (Array.isArray(o.iphoneReadyKeys) ? o.iphoneReadyKeys : []);
  if (keys.length === 1) return { target: keys[0], ambiguous: false };
  if (keys.length > 1) return { target: null, ambiguous: true };
  return { target: 'paired', ambiguous: false };
}

const ShunProtocol = {
  CHUNK_SIZE, SEND_CHUNK_MIN, SEND_CHUNK_MAX, SEND_CHUNK_DEFAULT, SEND_READ_BLOCK_SIZE,
  BUFFERED_AMOUNT_LOW, BUFFERED_AMOUNT_HIGH, PROGRESS_INTERVAL_MS, sendChunkSize, routeFromStats,
  ICE_CONFIG, BROKERS, ROOM_TTL_MS, PAIR_PRESENCE_MS, PAIR_PRESENCE_STALE_MS,
  RECV_WRITE_BATCH, ACK_TIMEOUT_MS, PAYLOAD_MAX_INPUT_CHARS, PAYLOAD_MAX_BYTES,
  bytesToB64url, b64urlToBytes, encodePayload, decodePayload, splitChunks, joinChunks,
  formatBytes, formatSpeed, formatEta, progressSuffix, validateMeta, sanitizeFileName,
  splitNameExt, candidateName, syncValidateRelPath, makeId, makeRoomCode, normalizeRoomCode,
  roomTopics, mqttEncodeVarint, mqttDecodeVarint, mqttUtf8, mqttPacket, mqttBuildConnect,
  mqttBuildSubscribe, mqttBuildPublish, mqttBuildPing, mqttBuildDisconnect, mqttParsePackets,
  createSha256, bytesToHex, sha256OfChunks, sha256HexOfString, randomHex, pairIdFromSecret,
  pairTopics, isOfferer, parseFingerprint, verificationCode, chunkPlan, isPresenceFresh,
  launchDecision, PAIRING_MAX_RECORDS, isValidPeerId, sanitizePairingRecord, makePairingRecord,
  sanitizePairingList, upsertPairing, tryUpsertPairing, pairingListFull, removePairing, findPairing, savedLinkHelloOk,
  createIphonePairingGate, shouldAcceptIphonePairRecord, acceptNativePairRecord,
  AUTH_PRESENCE_WINDOW_MS, AUTH_TIMEOUT_MS, hmacSha256Hex, authProof, proofEquals, fingerprintOf,
  presenceProof, presenceMessageOk, signalAuth, signalAuthOk, isValidChallenge,
  helloAuth, helloAuthOk, unpairMessageOk, dropTargetDecision
};
if (typeof module !== 'undefined' && module.exports) module.exports = ShunProtocol;
if (typeof window !== 'undefined') window.ShunProtocol = ShunProtocol;
