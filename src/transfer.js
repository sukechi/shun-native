/* Shun Transfer native transfer engine.
   Wire-compatible with the web app: meta -> binary chunks -> done -> ack.
   File bytes stream through the Rust bridge so GB-class files never sit
   in JS memory; SHA-256 is computed in Rust on both sides. */
(function () {
  'use strict';
  const P = (typeof window !== 'undefined' && window.ShunProtocol) || (typeof module !== 'undefined' ? require('./protocol.js') : null);

  class TransferEngine {
    /* bridge: {
         fileInfo(path) -> {name,size,sha256},
         readChunk(path, offset, length) -> Uint8Array,
         recvBegin(name) -> recvId,
         recvWrite(recvId, Uint8Array),
         recvFinish(recvId, expectedSha256, declaredSize) -> {savedName, hashOk, sha256, received},
         recvAbort(recvId)
       }
       hooks: { onSendProgress, onSendDone, onRecvProgress, onRecvDone,
                onControl(msg, link), confirmReceive(meta, peerKind) -> Promise<boolean>,
                log(msg) } */
    constructor(bridge, hooks) {
      this.bridge = bridge;
      this.hooks = hooks || {};
      this.link = null;
      this.peerKind = 'paired'; // 'paired' | 'room'
      this.pendingAcks = new Map();
      this.recvState = null;
      this.recvChain = Promise.resolve();
      this.sending = false;
      // Saved links start untrusted: no file may be sent or received
      // until the peer proves the pairing secret (hello challenge-
      // response). Room links are explicitly attached as ready.
      this.transferReady = false;
    }
    attach(link, peerKind, transferReady) {
      this.link = link;
      this.peerKind = peerKind || 'paired';
      this.transferReady = transferReady === true;
    }
    setTransferReady(ready) {
      this.transferReady = ready === true;
      if (!this.transferReady && this.recvState) {
        const st = this.recvState;
        this.recvState = null;
        this.bridge.recvAbort(st.recvId).catch(() => {});
      }
    }
    detach() {
      this.transferReady = false;
      this.link = null;
      for (const id of Array.from(this.pendingAcks.keys())) this._resolveAck({ id, ok: false, reason: '接続が切れました' });
      if (this.recvState) {
        const st = this.recvState;
        this.recvState = null;
        this.bridge.recvAbort(st.recvId).catch(() => {});
      }
    }
    _waitAck(id, timeoutMs) {
      return new Promise(resolve => {
        const timer = setTimeout(() => { this.pendingAcks.delete(id); resolve(null); }, timeoutMs);
        this.pendingAcks.set(id, msg => { clearTimeout(timer); this.pendingAcks.delete(id); resolve(msg); });
      });
    }
    _resolveAck(msg) {
      const fn = this.pendingAcks.get(msg.id);
      if (fn) fn(msg);
    }
    sendControl(obj) {
      if (this.link) this.link.send(JSON.stringify(obj));
    }
    async sendFile(path) {
      if (!this.transferReady) throw new Error('相手の本人確認が終わっていないため送れません');
      if (!this.link || !this.link.open) throw new Error('まだ接続できていません');
      if (this.sending) throw new Error('別のファイルを送信中です');
      this.sending = true;
      try {
        const info = await this.bridge.fileInfo(path);
        const id = P.makeId();
        if (this.hooks.onSendProgress) this.hooks.onSendProgress({ path, name: info.name, sent: 0, size: info.size, phase: 'hash' });
        this.link.send(JSON.stringify({ t: 'meta', id, name: info.name, size: info.size, type: info.type || '', sha256: info.sha256 || '' }));
        let sent = 0;
        const startedAt = Date.now();
        if (info.size === 0) this.link.send(new Uint8Array(0));
        for (const step of P.chunkPlan(info.size)) {
          if (step.length === 0) continue;
          await this.link.waitDrain();
          if (!this.link.open) throw new Error('送信中に接続が切れました');
          const chunk = await this.bridge.readChunk(path, step.offset, step.length);
          this.link.send(chunk);
          sent += chunk.length;
          if (this.hooks.onSendProgress) this.hooks.onSendProgress({ path, name: info.name, sent, size: info.size, phase: 'send', startedAt });
        }
        const ackPromise = this._waitAck(id, P.ACK_TIMEOUT_MS);
        this.link.send(JSON.stringify({ t: 'done', id }));
        const ack = await ackPromise;
        const result = { path, name: info.name, size: info.size, ack };
        if (this.hooks.onSendDone) this.hooks.onSendDone(result);
        return result;
      } finally {
        this.sending = false;
      }
    }
    onMessage(data) {
      this.recvChain = this.recvChain.then(() => this._handle(data)).catch(e => {
        if (this.hooks.log) this.hooks.log('受信処理でエラー: ' + (e && e.message ? e.message : e));
      });
    }
    async _handle(data) {
      if (typeof data === 'string') {
        let msg;
        try { msg = JSON.parse(data); } catch (e) { return; }
        if (msg.t === 'ack') { if (this.transferReady) this._resolveAck(msg); return; }
        if (msg.t === 'meta') {
          if (!this.transferReady) {
            // Unauthenticated peer: never prompt, never write. Reject so a
            // legitimate peer still waiting on auth sees why.
            if (msg.id) this.sendControl({ t: 'ack', id: msg.id, ok: false, reason: '本人確認が終わっていないため受け取れません' });
            if (this.hooks.log) this.hooks.log('本人確認前の相手からのファイルを受け取りませんでした');
            return;
          }
          await this._onMeta(msg); return;
        }
        if (msg.t === 'done') { if (this.transferReady) await this._onDone(msg); return; }
        if (msg.t && msg.t.indexOf('sync-') === 0) {
          // Web-app folder-sync control messages: not handled in Phase 1.
          // File transfers still work; sync rounds are a Phase 2 feature.
          if (this.hooks.log) this.hooks.log('相手のフォルダ同期メッセージを受け取りました（常駐版ではPhase 2で対応予定）');
          return;
        }
        if (this.hooks.onControl) this.hooks.onControl(msg, this.link);
        return;
      }
      // Binary chunk: dropped entirely until authenticated.
      if (!this.transferReady) return;
      const chunk = data instanceof Uint8Array ? data : new Uint8Array(data);
      await this._onChunk(chunk);
    }
    async _onMeta(msg) {
      const meta = P.validateMeta(msg);
      if (!meta) {
        if (this.hooks.log) this.hooks.log('相手から届いたファイル情報が不正なため、受信を始めませんでした');
        return;
      }
      if (this.recvState) {
        this.sendControl({ t: 'ack', id: meta.id, ok: false, reason: '別のファイルを受信中です。少し待ってから送ってください' });
        return;
      }
      // Receive-confirmation policy (settings-driven, decided by the app).
      if (this.hooks.confirmReceive) {
        const ok = await this.hooks.confirmReceive(meta, this.peerKind);
        if (!ok) {
          this.sendControl({ t: 'ack', id: meta.id, ok: false, reason: '受け取る側が受信を許可しませんでした' });
          if (this.hooks.onRecvDone) this.hooks.onRecvDone({ meta, ok: false, reason: '受信を許可しませんでした' });
          return;
        }
      }
      const saveName = meta.sync ? P.sanitizeFileName(meta.sync.p.split('/').pop()) : P.sanitizeFileName(meta.name);
      let recvId;
      try {
        recvId = await this.bridge.recvBegin(saveName);
      } catch (e) {
        this.sendControl({ t: 'ack', id: meta.id, ok: false, reason: '保存先フォルダへ書き込めません: ' + (e && e.message ? e.message : e) });
        if (this.hooks.onRecvDone) this.hooks.onRecvDone({ meta, ok: false, reason: '保存先フォルダへ書き込めません' });
        return;
      }
      this.recvState = {
        meta, recvId, received: 0, startedAt: Date.now(),
        batch: [], batchBytes: 0, failed: false
      };
      if (this.hooks.onRecvProgress) this.hooks.onRecvProgress({ meta, received: 0 });
    }
    async _flushBatch(st) {
      if (!st.batchBytes) return;
      const merged = P.joinChunks(st.batch);
      st.batch = []; st.batchBytes = 0;
      await this.bridge.recvWrite(st.recvId, merged);
    }
    async _onChunk(chunk) {
      const st = this.recvState;
      if (!st || st.failed) return;
      if (st.received + chunk.length > st.meta.size) {
        // Declared-size overrun: abort immediately (web app S2 cap).
        st.failed = true;
        const reason = '相手が申告サイズ（' + P.formatBytes(st.meta.size) + '）を超えるデータを送ってきたため、受信を中断しました';
        await this.bridge.recvAbort(st.recvId).catch(() => {});
        this.recvState = null;
        this.sendControl({ t: 'ack', id: st.meta.id, ok: false, received: st.received, reason, hashOk: false, sha256: '' });
        if (this.hooks.onRecvDone) this.hooks.onRecvDone({ meta: st.meta, ok: false, reason });
        return;
      }
      st.received += chunk.length;
      if (chunk.length) { st.batch.push(chunk); st.batchBytes += chunk.length; }
      if (st.batchBytes >= P.RECV_WRITE_BATCH) {
        try { await this._flushBatch(st); }
        catch (e) {
          st.failed = true;
          await this.bridge.recvAbort(st.recvId).catch(() => {});
          this.recvState = null;
          const reason = 'フォルダへの書き込みでエラーが出ました: ' + (e && e.message ? e.message : e);
          this.sendControl({ t: 'ack', id: st.meta.id, ok: false, received: st.received, reason, hashOk: false, sha256: '' });
          if (this.hooks.onRecvDone) this.hooks.onRecvDone({ meta: st.meta, ok: false, reason });
          return;
        }
      }
      if (this.hooks.onRecvProgress) this.hooks.onRecvProgress({ meta: st.meta, received: st.received, startedAt: st.startedAt });
    }
    async _onDone(msg) {
      const st = this.recvState;
      if (!st || st.meta.id !== msg.id) return;
      this.recvState = null;
      const meta = st.meta;
      let finish;
      try {
        await this._flushBatch(st);
        finish = await this.bridge.recvFinish(st.recvId, meta.sha256 || '', meta.size);
      } catch (e) {
        const reason = '保存を完了できませんでした: ' + (e && e.message ? e.message : e);
        this.sendControl({ t: 'ack', id: meta.id, ok: false, received: st.received, reason, hashOk: false, sha256: '' });
        if (this.hooks.onRecvDone) this.hooks.onRecvDone({ meta, ok: false, reason });
        return;
      }
      const sizeOk = finish.received === meta.size;
      const hashOk = meta.sha256 ? finish.hashOk === true : null;
      const ok = sizeOk && hashOk !== false;
      let reason = '';
      if (!sizeOk) reason = 'サイズが一致しませんでした（受信 ' + P.formatBytes(finish.received) + ' / 予定 ' + P.formatBytes(meta.size) + '）';
      else if (hashOk === false) reason = '中身が一致しませんでした（転送中に壊れた可能性があります）';
      this.sendControl({ t: 'ack', id: meta.id, ok, received: finish.received, reason, hashOk: hashOk, sha256: finish.sha256 || '' });
      if (this.hooks.onRecvDone) {
        this.hooks.onRecvDone({
          meta, ok, reason, savedName: finish.savedName, hashOk,
          note: ok ? (hashOk === true ? '中身そのまま（一致確認済み）' : '保存しました（照合コードなし）') : reason
        });
      }
    }
  }

  const api = { TransferEngine };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (typeof window !== 'undefined') window.ShunTransfer = api;
})();
