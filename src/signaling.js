/* Shun Transfer native signaling.
   Mirrors the web app's MQTT room signaling (host = offerer/receiver,
   guest = answerer/sender, 5-minute room TTL, pairing lock) and adds
   paired-device presence topics for zero-touch reconnect. */
(function () {
  'use strict';
  const P = (typeof window !== 'undefined' && window.ShunProtocol) || (typeof module !== 'undefined' ? require('./protocol.js') : null);

  class MqttClient {
    constructor() {
      this.ws = null; this.buf = new Uint8Array(0);
      this.handlers = []; this.pingTimer = null; this.packetId = 1;
      this.onClose = null;
    }
    connectOne(url, timeoutMs) {
      return new Promise((resolve, reject) => {
        let settled = false;
        const ws = new WebSocket(url, 'mqtt');
        ws.binaryType = 'arraybuffer';
        const to = setTimeout(() => { if (!settled) { settled = true; try { ws.close(); } catch (e) {} reject(new Error('timeout')); } }, timeoutMs || 5000);
        ws.onopen = () => { ws.send(P.mqttBuildConnect('shun-' + P.makeId())); };
        ws.onmessage = ev => {
          const data = new Uint8Array(ev.data);
          const merged = new Uint8Array(this.buf.length + data.length);
          merged.set(this.buf, 0); merged.set(data, this.buf.length);
          const { packets, rest } = P.mqttParsePackets(merged);
          this.buf = rest;
          for (const pkt of packets) {
            if (pkt.type === 2) {
              if (!settled) {
                settled = true; clearTimeout(to);
                if (pkt.returnCode === 0) { this.ws = ws; this.startPing(); resolve(); }
                else { try { ws.close(); } catch (e) {} reject(new Error('connack ' + pkt.returnCode)); }
              }
            } else if (pkt.type === 3) {
              for (const h of this.handlers) { try { h(pkt.topic, pkt.payload); } catch (e) {} }
            }
          }
        };
        ws.onerror = () => { if (!settled) { settled = true; clearTimeout(to); reject(new Error('ws error')); } };
        ws.onclose = () => { this.stopPing(); if (this.onClose) { try { this.onClose(); } catch (e) {} } };
      });
    }
    async connect(urls) {
      let lastErr = null;
      for (const url of urls) {
        try { await this.connectOne(url); return url; } catch (e) { lastErr = e; }
      }
      throw lastErr || new Error('中継サーバーに接続できませんでした');
    }
    startPing() {
      this.stopPing();
      this.pingTimer = setInterval(() => { if (this.ws && this.ws.readyState === 1) this.ws.send(P.mqttBuildPing()); }, 30000);
    }
    stopPing() { if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null; } }
    subscribe(topicsList) { if (this.ws) this.ws.send(P.mqttBuildSubscribe(this.packetId++, topicsList)); }
    publish(topic, payload) { if (this.ws && this.ws.readyState === 1) this.ws.send(P.mqttBuildPublish(topic, payload)); }
    onMessage(h) { this.handlers.push(h); }
    close() {
      this.stopPing();
      if (this.ws) { try { this.ws.send(P.mqttBuildDisconnect()); } catch (e) {} try { this.ws.close(); } catch (e) {} this.ws = null; }
    }
  }

  /* One WebRTC peer connection + data channel with the web app's channel
     settings (binaryType arraybuffer, bufferedAmountLowThreshold). */
  class PeerLink {
    constructor(hooks) {
      this.hooks = hooks || {};
      this.pc = new RTCPeerConnection(P.ICE_CONFIG);
      this.dc = null;
      this.remoteReady = false;
      this.pendingCandidates = [];
      this.closed = false;
      this.pc.onconnectionstatechange = () => {
        if (this.hooks.onState) this.hooks.onState(this.pc.connectionState);
      };
    }
    attachChannel(channel) {
      this.dc = channel;
      this.dc.binaryType = 'arraybuffer';
      this.dc.bufferedAmountLowThreshold = P.BUFFERED_AMOUNT_LOW;
      this.dc.onopen = () => { if (this.hooks.onOpen) this.hooks.onOpen(this); };
      this.dc.onclose = () => { if (this.hooks.onClose) this.hooks.onClose(this); };
      this.dc.onmessage = ev => { if (this.hooks.onMessage) this.hooks.onMessage(ev.data, this); };
    }
    createChannel() {
      this.attachChannel(this.pc.createDataChannel('shun'));
      return this.dc;
    }
    async addRemoteCandidate(cand) {
      if (!this.remoteReady) { this.pendingCandidates.push(cand); return; }
      try { await this.pc.addIceCandidate(cand); } catch (e) {}
    }
    async flushCandidates() {
      this.remoteReady = true;
      const list = this.pendingCandidates; this.pendingCandidates = [];
      for (const c of list) { try { await this.pc.addIceCandidate(c); } catch (e) {} }
    }
    wireIce(publishFn) {
      this.pc.onicecandidate = e => {
        if (e.candidate) publishFn(JSON.stringify(e.candidate));
      };
    }
    send(data) {
      if (this.dc && this.dc.readyState === 'open') { this.dc.send(data); return true; }
      return false;
    }
    get open() { return !!(this.dc && this.dc.readyState === 'open'); }
    /* Largest data-channel message this peer accepts, derived from the
       SCTP transport limit (64KB fallback when unavailable). */
    maxChunkSize() {
      const max = this.pc && this.pc.sctp ? this.pc.sctp.maxMessageSize : undefined;
      return P.sendChunkSize(max);
    }
    /* 'direct' | 'relay' | 'unknown' for the selected ICE pair, so the UI
       can warn when traffic goes through a TURN relay (much slower). */
    async connectionRoute() {
      if (!this.pc || typeof this.pc.getStats !== 'function') return 'unknown';
      try { return P.routeFromStats(await this.pc.getStats()); }
      catch (e) { return 'unknown'; }
    }
    /* Flow control with hysteresis: pause above BUFFERED_AMOUNT_HIGH
       (4MB queued) until bufferedamountlow fires at BUFFERED_AMOUNT_LOW
       (1MB), so the SCTP pipe stays full instead of draining to empty
       between small chunks. The 250ms timeout is a safety re-check. */
    async waitDrain() {
      if (!this.dc) return;
      while (this.dc.bufferedAmount > P.BUFFERED_AMOUNT_HIGH && this.dc.readyState === 'open') {
        await new Promise(resolve => {
          let settled = false;
          const done = () => {
            if (settled) return;
            settled = true;
            clearTimeout(to);
            if (this.dc && typeof this.dc.removeEventListener === 'function') {
              this.dc.removeEventListener('bufferedamountlow', done);
            }
            resolve();
          };
          const to = setTimeout(done, 250);
          if (typeof this.dc.addEventListener === 'function') {
            this.dc.addEventListener('bufferedamountlow', done, { once: true });
          }
        });
      }
    }
    close() {
      this.closed = true;
      try { if (this.dc) this.dc.close(); } catch (e) {}
      try { this.pc.close(); } catch (e) {}
    }
  }

  /* Room host: identical semantics to the web app's receiver side.
     Creates a 6-char room, offers on join, locks on answer, 5-min TTL. */
  async function startRoomHost(hooks) {
    hooks = hooks || {};
    const roomCode = P.makeRoomCode();
    const topics = P.roomTopics(roomCode);
    const sessionId = P.makeId();
    const mqtt = new MqttClient();
    const usedUrl = await mqtt.connect(P.BROKERS);
    const brokerIndex = P.BROKERS.indexOf(usedUrl);
    const link = new PeerLink(hooks);
    link.createChannel();
    link.wireIce(payload => mqtt.publish(topics.iceReceiver, payload));
    let offerCode = null;
    let pairingLocked = false;
    let roomClosed = false;
    const closeRoom = () => {
      if (roomClosed) return;
      roomClosed = true;
      try { mqtt.publish(topics.ctrl, JSON.stringify({ t: 'close' })); } catch (e) {}
      setTimeout(() => { try { mqtt.close(); } catch (e) {} }, 800);
    };
    const expiry = setTimeout(() => {
      if (link.open) return;
      pairingLocked = true;
      closeRoom();
      if (hooks.onExpire) hooks.onExpire();
    }, P.ROOM_TTL_MS);
    const prevOnOpen = hooks.onOpen;
    link.hooks.onOpen = l => {
      pairingLocked = true;
      clearTimeout(expiry);
      closeRoom(); // connection lock: nobody else can enter this room
      if (prevOnOpen) prevOnOpen(l);
    };
    mqtt.subscribe([topics.answer, topics.iceSender, topics.ctrl]);
    mqtt.onMessage(async (topic, payload) => {
      try {
        if (topic === topics.ctrl) {
          const m = JSON.parse(payload);
          if (m.t === 'join') {
            if (pairingLocked) return;
            if (!offerCode) {
              const offer = await link.pc.createOffer();
              await link.pc.setLocalDescription(offer);
              offerCode = await P.encodePayload({ v: 1, kind: 'offer', id: sessionId, sdp: link.pc.localDescription.sdp });
            }
            mqtt.publish(topics.offer, offerCode);
          }
        } else if (topic === topics.answer) {
          if (pairingLocked) return;
          const p = await P.decodePayload(payload);
          if (p.kind === 'answer' && p.id === sessionId) {
            pairingLocked = true;
            try {
              await link.pc.setRemoteDescription({ type: 'answer', sdp: p.sdp });
              await link.flushCandidates();
            } catch (e) { pairingLocked = false; throw e; }
          }
        } else if (topic === topics.iceSender) {
          await link.addRemoteCandidate(JSON.parse(payload));
        }
      } catch (e) { if (hooks.onError) hooks.onError(e); }
    });
    return {
      roomCode, brokerIndex, link, sessionId,
      url: 'https://sukechi.github.io/shun-transfer/?room=' + roomCode + '&b=' + brokerIndex,
      stop() { clearTimeout(expiry); closeRoom(); link.close(); }
    };
  }

  /* Room guest: identical semantics to the web app's sender side. */
  async function joinRoom(code, pinnedBroker, hooks) {
    hooks = hooks || {};
    const room = P.normalizeRoomCode(code);
    if (!room) throw new Error('部屋コードは英数字6文字です');
    const topics = P.roomTopics(room);
    const candidates = (typeof pinnedBroker === 'number' && pinnedBroker >= 0 && pinnedBroker < P.BROKERS.length)
      ? [P.BROKERS[pinnedBroker]] : P.BROKERS.slice();
    let lastErr = null;
    for (const brokerUrl of candidates) {
      const mqtt = new MqttClient();
      const link = new PeerLink(hooks);
      let answeredOffer = false;
      let pairingLocked = false;
      let roomCloseSeen = false;
      let joinTimer = null;
      try {
        await mqtt.connect([brokerUrl]);
        link.pc.ondatachannel = e => link.attachChannel(e.channel);
        link.wireIce(payload => mqtt.publish(topics.iceSender, payload));
        mqtt.subscribe([topics.offer, topics.iceReceiver, topics.ctrl]);
        const offerArrived = new Promise(resolve => { link._offerResolve = resolve; });
        mqtt.onMessage(async (topic, payload) => {
          try {
            if (topic === topics.offer) {
              if (answeredOffer || pairingLocked) return;
              const p = await P.decodePayload(payload);
              if (p.kind !== 'offer') return;
              answeredOffer = true;
              pairingLocked = true;
              if (joinTimer) { clearInterval(joinTimer); joinTimer = null; }
              try {
                await link.pc.setRemoteDescription({ type: 'offer', sdp: p.sdp });
                await link.flushCandidates();
                const answer = await link.pc.createAnswer();
                await link.pc.setLocalDescription(answer);
                const code2 = await P.encodePayload({ v: 1, kind: 'answer', id: p.id, sdp: link.pc.localDescription.sdp });
                mqtt.publish(topics.answer, code2);
              } catch (e) { pairingLocked = false; answeredOffer = false; throw e; }
              if (link._offerResolve) link._offerResolve(true);
            } else if (topic === topics.iceReceiver) {
              await link.addRemoteCandidate(JSON.parse(payload));
            } else if (topic === topics.ctrl) {
              const m = JSON.parse(payload);
              if (m.t === 'close' && !link.open) {
                roomCloseSeen = true;
                if (joinTimer) { clearInterval(joinTimer); joinTimer = null; }
                if (link._offerResolve) link._offerResolve(false);
              }
            }
          } catch (e) { if (hooks.onError) hooks.onError(e); }
        });
        const sendJoin = () => mqtt.publish(topics.ctrl, JSON.stringify({ t: 'join' }));
        sendJoin();
        joinTimer = setInterval(sendJoin, 2500);
        const ok = await Promise.race([offerArrived, new Promise(r => setTimeout(() => r(false), 9000))]);
        if (joinTimer) { clearInterval(joinTimer); joinTimer = null; }
        if (ok) {
          const prevOnOpen = hooks.onOpen;
          link.hooks.onOpen = l => { try { mqtt.close(); } catch (e) {} if (prevOnOpen) prevOnOpen(l); };
          return { roomCode: room, link, stop() { try { mqtt.close(); } catch (e) {} link.close(); } };
        }
        lastErr = new Error(roomCloseSeen ? 'この部屋は閉じています（期限切れ、または既に接続済みの部屋です）' : '相手が見つかりませんでした');
        try { mqtt.close(); } catch (e) {}
        link.close();
        if (roomCloseSeen) break;
      } catch (e) {
        lastErr = e;
        if (joinTimer) { clearInterval(joinTimer); joinTimer = null; }
        try { mqtt.close(); } catch (e2) {}
        link.close();
      }
    }
    throw lastErr || new Error('相手が見つかりませんでした');
  }

  /* Paired-device connector: presence heartbeat on pair topics derived from
     the pairing secret; deterministic offerer; auto-reconnect with backoff.
     Used for the PC<->PC pairing and for each remembered iPhone alike:
     pass {deviceId, deviceName, pairing:{peerId,peerName,secret,pairId}}.
     Presence, offer and answer all carry a secret-keyed HMAC proof (see
     protocol.js): deviceId alone is public and spoofable, so nothing here
     trusts it without the proof. The data-channel hello proof (app layer)
     then gates all transfers. */
  class PairConnector {
    constructor(settings, hooks) {
      this.deviceId = settings.deviceId;
      this.deviceName = settings.deviceName;
      this.pairing = settings.pairing;
      this.hooks = hooks || {};
      this.stopped = false;
      this.link = null;
      this.mqtt = null;
      this.peerOnline = false;
      this.backoffMs = 2000;
      this._timers = [];
    }
    _timer(fn, ms) { const t = setInterval(fn, ms); this._timers.push(t); return t; }
    _clearTimers() { for (const t of this._timers) clearInterval(t); this._timers = []; }
    setPeerOnline(on) {
      if (this.peerOnline !== on) {
        this.peerOnline = on;
        if (this.hooks.onPresence) this.hooks.onPresence(on);
      }
    }
    async start() {
      this.stopped = false;
      while (!this.stopped) {
        try {
          await this._session();
        } catch (e) {
          if (this.hooks.onError) this.hooks.onError(e);
        }
        this.setPeerOnline(false);
        this._clearTimers();
        if (this.mqtt) { try { this.mqtt.close(); } catch (e) {} this.mqtt = null; }
        if (this.link) { this.link.close(); this.link = null; }
        if (this.stopped) break;
        await new Promise(r => setTimeout(r, this.backoffMs));
        this.backoffMs = Math.min(this.backoffMs * 1.6, 30000);
      }
    }
    stop() {
      this.stopped = true;
      this._clearTimers();
      if (this.mqtt) { try { this.mqtt.close(); } catch (e) {} this.mqtt = null; }
      if (this.link) { this.link.close(); this.link = null; }
      this.setPeerOnline(false);
    }
    async _session() {
      const pairing = this.pairing;
      const topics = P.pairTopics(pairing.pairId);
      const offerer = P.isOfferer(this.deviceId, pairing.peerId);
      let peerSeenAt = 0;
      let offerSentAt = 0;
      let answeredId = null;
      let dcOpened = false;
      // Meet on the first broker both sides can reach: try brokers in order,
      // listening briefly for peer presence on each.
      let mqtt = null;
      let firstReachable = null;
      const sessionStartedAt = Date.now();
      for (const brokerUrl of P.BROKERS) {
        if (this.stopped) { if (firstReachable) firstReachable.close(); return; }
        const cand = new MqttClient();
        try { await cand.connect([brokerUrl]); } catch (e) { continue; }
        cand.subscribe([topics.presence, offerer ? topics.answer : topics.offer, offerer ? topics.iceAnswerer : topics.iceOfferer, topics.ctrl]);
        const found = await new Promise(resolve => {
          // Presence beats every 5s: listen a little longer than one beat.
          const to = setTimeout(() => resolve(false), 6500);
          const mqtt = cand;
          mqtt.onMessage((topic, payload) => {
            if (topic !== topics.presence) return;
            try {
              const m = JSON.parse(payload);
              if (P.presenceMessageOk(pairing, m)) { peerSeenAt = Date.now(); clearTimeout(to); resolve(true); }
            } catch (e) {}
          });
          const beat = () => { const ts = Date.now(); mqtt.publish(topics.presence, JSON.stringify({ deviceId: this.deviceId, name: this.deviceName, ts, auth: P.presenceProof(pairing.secret, this.deviceId, ts) })); };
          beat();
          this._timer(beat, P.PAIR_PRESENCE_MS);
        });
        if (this.stopped) { cand.close(); if (firstReachable) firstReachable.close(); return; }
        if (found) { mqtt = cand; break; }
        // Peer not on this broker: remember the first reachable one as the
        // fallback and keep scanning the others. If the peer is on a
        // different broker we meet it there; otherwise we sit on the
        // fallback and rescan when the session restarts (see poll below).
        if (!firstReachable) firstReachable = cand; else cand.close();
      }
      if (mqtt && firstReachable) firstReachable.close();
      if (!mqtt) mqtt = firstReachable;
      if (!mqtt) throw new Error('中継サーバーに接続できませんでした');
      this.mqtt = mqtt;
      const link = new PeerLink({
        onOpen: l => {
          dcOpened = true;
          this.backoffMs = 2000;
          try { mqtt.publish(topics.ctrl, JSON.stringify({ t: 'close' })); } catch (e) {}
          setTimeout(() => { try { mqtt.close(); } catch (e) {} }, 800);
          if (this.hooks.onLink) this.hooks.onLink(l);
        },
        onClose: () => { /* session promise resolves via poll below */ },
        onMessage: (data, l) => { if (this.hooks.onMessage) this.hooks.onMessage(data, l); },
        onState: s => {
          if (s === 'failed' && !dcOpened) iceFailed = true;
          if (this.hooks.onState) this.hooks.onState(s);
        }
      });
      // The broker connection can drop before the peer ever connects
      // (public brokers restart / time out idle clients). Without this the
      // session would poll forever on a dead socket and never reconnect.
      let iceFailed = false;
      let brokerLost = false;
      mqtt.onClose = () => { if (!dcOpened && !this.stopped) brokerLost = true; };
      this.link = link;
      if (offerer) link.createChannel();
      else link.pc.ondatachannel = e => link.attachChannel(e.channel);
      link.wireIce(payload => mqtt.publish(offerer ? topics.iceOfferer : topics.iceAnswerer, payload));
      let sessionId = P.makeId();
      mqtt.onMessage(async (topic, payload) => {
        try {
          if (topic === topics.presence) {
            const m = JSON.parse(payload);
            if (P.presenceMessageOk(pairing, m)) {
              peerSeenAt = Date.now();
              this.setPeerOnline(true);
              // Offer when the peer appears; re-offer if no answer/DC
              // within 8s (e.g. the first offer was published before the
              // peer subscribed, or the peer restarted its connector).
              if (offerer && !dcOpened && (!offerSentAt || Date.now() - offerSentAt > 8000)) {
                offerSentAt = Date.now();
                sessionId = P.makeId();
                const offer = await link.pc.createOffer();
                await link.pc.setLocalDescription(offer);
                const sdp = link.pc.localDescription.sdp;
                const auth = P.signalAuth(pairing.secret, { kind: 'offer', id: sessionId, senderId: this.deviceId, recipientId: pairing.peerId, senderSdp: sdp });
                const code = await P.encodePayload({ v: 1, kind: 'offer', id: sessionId, sdp, deviceId: this.deviceId, auth });
                mqtt.publish(topics.offer, code);
              }
            }
          } else if (topic === topics.answer && offerer) {
            const p = await P.decodePayload(payload);
            // Answer must name the remembered peer AND prove the secret,
            // bound to this session and both DTLS fingerprints.
            if (p.kind === 'answer' && p.id === sessionId && answeredId !== p.id &&
                p.deviceId === pairing.peerId &&
                P.signalAuthOk(pairing.secret, { kind: 'answer', id: p.id, senderId: p.deviceId, recipientId: this.deviceId, senderSdp: p.sdp, recipientSdp: link.pc.localDescription && link.pc.localDescription.sdp, auth: p.auth })) {
              answeredId = p.id;
              await link.pc.setRemoteDescription({ type: 'answer', sdp: p.sdp });
              await link.flushCandidates();
            }
          } else if (topic === topics.offer && !offerer) {
            const p = await P.decodePayload(payload);
            if (p.kind !== 'offer' || p.deviceId !== pairing.peerId) return;
            if (!P.signalAuthOk(pairing.secret, { kind: 'offer', id: p.id, senderId: p.deviceId, recipientId: this.deviceId, senderSdp: p.sdp, auth: p.auth })) return;
            if (answeredId === p.id) return; // same offer already answered
            answeredId = p.id;
            await link.pc.setRemoteDescription({ type: 'offer', sdp: p.sdp });
            await link.flushCandidates();
            const answer = await link.pc.createAnswer();
            await link.pc.setLocalDescription(answer);
            const sdp = link.pc.localDescription.sdp;
            const auth = P.signalAuth(pairing.secret, { kind: 'answer', id: p.id, senderId: this.deviceId, recipientId: pairing.peerId, senderSdp: sdp, recipientSdp: p.sdp });
            const code = await P.encodePayload({ v: 1, kind: 'answer', id: p.id, sdp, deviceId: this.deviceId, auth });
            mqtt.publish(topics.answer, code);
          } else if (topic === topics.iceAnswerer || topic === topics.iceOfferer) {
            await link.addRemoteCandidate(JSON.parse(payload));
          }
        } catch (e) { if (this.hooks.onError) this.hooks.onError(e); }
      });
      // Presence heartbeat (also covers the broker-scan timer above).
      const beat = () => { if (mqtt) { const ts = Date.now(); mqtt.publish(topics.presence, JSON.stringify({ deviceId: this.deviceId, name: this.deviceName, ts, auth: P.presenceProof(pairing.secret, this.deviceId, ts) })); } };
      beat();
      this._timer(beat, P.PAIR_PRESENCE_MS);
      // Session ends when the data channel closes after opening, or when the
      // peer vanishes for a long stretch before opening.
      await new Promise(resolve => {
        const poll = setInterval(() => {
          if (this.stopped) { clearInterval(poll); resolve(); return; }
          if (dcOpened && !link.open) { clearInterval(poll); resolve(); return; }
          // Restart (new broker scan + fresh PeerConnection) when the
          // broker dropped, ICE failed, or no peer has shown up for a while.
          if (!dcOpened && (brokerLost || iceFailed ||
              Date.now() - Math.max(peerSeenAt, sessionStartedAt) > 60000)) {
            clearInterval(poll); resolve(); return;
          }
          if (!dcOpened && peerSeenAt && !P.isPresenceFresh(peerSeenAt, Date.now())) {
            this.setPeerOnline(false);
            offerSentAt = 0; answeredId = null;
          }
        }, 1000);
        this._timers.push(poll);
      });
    }
  }

  const api = { MqttClient, PeerLink, startRoomHost, joinRoom, PairConnector };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (typeof window !== 'undefined') window.ShunSignaling = api;
})();
