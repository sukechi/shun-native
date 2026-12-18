/* Shun Transfer native app coordinator (v0.2.1).
   Links: paired PC / each remembered iPhone / one-time QR room each get
   their own TransferEngine, and the send queue is addressed per target, so
   a file dropped for the paired PC can never leak to a connected iPhone
   (and vice versa). Desktop-icon drops send silently: progress, queueing
   and failures are reported by Windows toast + tray, never by popping the
   window open. */
(function () {
  'use strict';
  const P = window.ShunProtocol;
  const S = window.ShunSignaling;
  const B = window.ShunBridge;
  const $ = id => document.getElementById(id);

  let settings = null;
  let links = new Map(); // key -> {key, link, kind:'paired'|'iphone'|'room', peerId, peerName, engine}
  let roomSession = null; // {stop(), kind:'host'|'guest', purpose:'pair'|'iphone'}
  let pairConnector = null;
  let pairOnline = false;
  let iphoneConnectors = new Map(); // peerId -> {connector, online}
  let sendQueue = []; // {path, target}
  let drainingTargets = new Set();
  let busyLabel = '';
  let pairingFlow = null; // PC<->PC first pairing {role, selfConfirmed, hostConfirmed, guestConfirmed, peerHello}
  let iphoneGate = P.createIphonePairingGate();
  let iphoneApproveTimer = null;
  let confirmResolve = null;
  let clearDataArmed = false;
  let clearDataTimer = null;

  function setStatus(msg, kind) {
    const el = $('status');
    el.textContent = msg;
    el.className = 'status ' + (kind || '');
  }
  function log(msg) {
    const li = document.createElement('li');
    li.textContent = new Date().toLocaleTimeString('ja-JP') + ' ' + msg;
    const list = $('log-list');
    list.prepend(li);
    while (list.children.length > 50) list.removeChild(list.lastChild);
    B.log(msg);
  }
  function addListItem(id, text) {
    const li = document.createElement('li');
    li.textContent = text;
    $(id).prepend(li);
  }
  function updateBar(id, pct) { $(id).style.width = Math.max(0, Math.min(100, pct)) + '%'; }

  /* Toast only when the window is hidden (icon drop / tray resident), so
     manual sends in the open window do not spam notifications. */
  function notifyHidden(title, body) {
    if (document.visibilityState === 'hidden') B.notify(title, body).catch(() => {});
  }

  /* Short route suffix for the peer status / tray: a TURN relay is the
     usual reason a same-room transfer crawls, so name it plainly. */
  function routeSuffix() {
    const paired = links.get('paired');
    const entry = (paired && paired.link.open && paired.route)
      ? paired
      : Array.from(links.values()).find(e => e.link.open && e.route);
    if (!entry) return '';
    if (entry.route === 'direct') return '（直接）';
    if (entry.route === 'relay') return '（中継・遅くなる場合があります）';
    return '';
  }
  function refreshPeerStatus() {
    const iphoneOnline = Array.from(iphoneConnectors.values()).filter(c => c.online).length;
    let state = 'offline';
    let text;
    if (busyLabel) { state = 'busy'; text = busyLabel; }
    else if (settings && settings.pairing) {
      state = pairOnline ? 'online' : 'offline';
      text = (pairOnline ? '相手オンライン: ' : '相手オフライン: ') + settings.pairing.peerName + (pairOnline ? routeSuffix() : '');
    } else if (links.size) { state = 'online'; text = '接続中' + routeSuffix(); }
    else text = 'ペアリングされていません';
    if (iphoneOnline) text += '／iPhone接続中 ' + iphoneOnline + '台';
    if (sendQueue.length) text += '（送信待ち ' + sendQueue.length + '件）';
    $('peer-dot').className = 'dot ' + (state === 'online' ? 'green' : state === 'busy' ? 'amber' : 'gray');
    $('peer-text').textContent = text;
    B.setTrayStatus(state, 'シュン転送: ' + text).catch(() => {});
  }

  async function persist() {
    await B.saveSettings(settings);
  }

  /* ---- link registry ---- */
  function makeEngine(entry) {
    return new window.ShunTransfer.TransferEngine(B, {
      log,
      confirmReceive: (meta, peerKind) => confirmReceive(meta, peerKind, entry.peerName, entry),
      onSendProgress: p => {
        $('send-progress-wrap').style.display = 'block';
        updateBar('send-bar', p.size ? p.sent / p.size * 100 : 100);
        $('send-label').textContent = (p.phase === 'hash' ? '中身を確認しています: ' : '送信中: ') + p.name + ' ' + P.formatBytes(p.sent) + ' / ' + P.formatBytes(p.size) + (p.startedAt ? P.progressSuffix(p.sent, p.size, p.startedAt) : '');
        busyLabel = '送信中: ' + p.name;
        refreshPeerStatus();
      },
      onSendDone: () => {
        $('send-label').textContent = sendQueue.length ? '次のファイルを送ります…' : '送信が終わりました';
        busyLabel = '';
        refreshPeerStatus();
      },
      onRecvProgress: p => {
        $('recv-progress-wrap').style.display = 'block';
        updateBar('recv-bar', p.meta.size ? p.received / p.meta.size * 100 : 100);
        $('recv-label').textContent = '受信中: ' + p.meta.name + ' ' + P.formatBytes(p.received) + ' / ' + P.formatBytes(p.meta.size) + (p.startedAt ? P.progressSuffix(p.received, p.meta.size, p.startedAt) : '');
        busyLabel = '受信中: ' + p.meta.name;
        refreshPeerStatus();
      },
      onRecvDone: r => {
        $('recv-label').textContent = r.ok ? ('受信完了: ' + r.meta.name + '（' + r.note + '）') : ('受信失敗: ' + r.meta.name + ' — ' + r.reason);
        addListItem('recv-list', r.ok
          ? ('保存しました: ' + (r.savedName || r.meta.name) + ' (' + P.formatBytes(r.meta.size) + ') — ' + r.note)
          : ('受信失敗: ' + r.meta.name + ' — ' + r.reason));
        if (r.ok) B.notify('シュン転送: 受信完了', r.meta.name + ' を保存しました（' + r.note + '）').catch(() => {});
        else notifyHidden('シュン転送: 受信失敗', r.meta.name + ' — ' + r.reason);
        busyLabel = '';
        refreshPeerStatus();
      },
      onControl: msg => handleControl(msg, entry)
    });
  }

  /* Saved links (paired PC / remembered iPhone) start UNauthenticated:
     the engine refuses to send or receive until the peer answers our
     hello challenge with a valid secret proof (see handleControl).
     Room links have no secret; they keep the existing behaviour
     (receive confirmation unless the user opted into always-auto). */
  function registerLink(key, link, kind, peerId, peerName, record) {
    unregisterLink(key, true);
    const saved = kind === 'paired' || kind === 'iphone';
    const entry = {
      key, link, kind, peerId: peerId || '', peerName: peerName || '相手', engine: null,
      record: saved ? (record || null) : null,
      route: '',
      transferReady: !saved,
      authChallenge: saved ? P.randomHex(16) : null,
      authTimer: null
    };
    entry.engine = makeEngine(entry);
    entry.engine.attach(link, kind === 'room' ? 'room' : 'paired', entry.transferReady);
    links.set(key, entry);
    if (saved) {
      entry.authTimer = setTimeout(() => {
        if (!entry.transferReady && links.get(key) === entry) {
          log(entry.peerName + ' の本人確認が終わらないため切断しました（古い版か、別の端末の可能性があります）');
          entry.link.close();
        }
      }, P.AUTH_TIMEOUT_MS);
    }
    const prevClose = link.hooks.onClose;
    link.hooks.onMessage = data => entry.engine.onMessage(data);
    link.hooks.onClose = l => {
      if (entry.authTimer) { clearTimeout(entry.authTimer); entry.authTimer = null; }
      if (links.get(key) === entry) {
        entry.engine.detach();
        links.delete(key);
        log(entry.peerName + ' との接続が切れました');
        refreshPeerStatus();
        updateIphoneUI();
      }
      if (prevClose) prevClose(l);
    };
    refreshPeerStatus();
    probeConnectionRoute(key, entry);
    return entry;
  }
  /* After the channel opens, ask WebRTC whether the selected ICE pair is
     direct or via a TURN relay and show it in the peer status / tray.
     Stats can lag the open event, so retry briefly while unknown. */
  function probeConnectionRoute(key, entry) {
    if (!entry.link || typeof entry.link.connectionRoute !== 'function') return;
    let attempts = 0;
    const probe = async () => {
      if (links.get(key) !== entry || !entry.link.open) return;
      attempts++;
      const route = await entry.link.connectionRoute().catch(() => 'unknown');
      if (links.get(key) !== entry || !entry.link.open) return;
      if (route === 'direct' || route === 'relay') {
        entry.route = route;
        log(entry.peerName + ' との接続経路: ' + (route === 'direct' ? '直接' : '中継（遅くなる場合があります）'));
        refreshPeerStatus();
      } else if (attempts < 4) {
        setTimeout(probe, 1000);
      }
    };
    probe();
  }
  function unregisterLink(key, silent) {
    const entry = links.get(key);
    if (!entry) return;
    if (entry.authTimer) { clearTimeout(entry.authTimer); entry.authTimer = null; }
    links.delete(key);
    entry.engine.detach();
    if (!silent) { try { entry.link.close(); } catch (e) {} }
    refreshPeerStatus();
  }
  function linkOpen(key) {
    const entry = links.get(key);
    return !!(entry && entry.link.open);
  }
  /* Open AND (for saved links) secret-proof verified. Only ready links
     may send or auto-receive. */
  function linkReady(key) {
    const entry = links.get(key);
    return !!(entry && entry.link.open && entry.transferReady);
  }

  /* ---- addressed send queue ---- */
  function defaultDropTarget() {
    const iphoneKeys = Array.from(links.keys()).filter(k => k.indexOf('iphone:') === 0 && linkOpen(k));
    return P.dropTargetDecision({
      hasPcPairing: !!settings.pairing,
      roomReady: linkReady('room'),
      iphoneKeys
    });
  }
  function targetName(target) {
    if (target === 'paired') return settings.pairing ? settings.pairing.peerName : '相手PC';
    if (target === 'room') { const e = links.get('room'); return e ? e.peerName : '相手'; }
    const rec = P.findPairing(settings.iphonePairings, target.slice('iphone:'.length));
    return rec ? rec.peerName : 'iPhone';
  }
  async function drainQueue(target) {
    if (drainingTargets.has(target)) return;
    drainingTargets.add(target);
    try {
      for (;;) {
        const idx = sendQueue.findIndex(item => item.target === target);
        const entry = links.get(target);
        if (idx < 0 || !entry || !entry.link.open || !entry.transferReady) break;
        const item = sendQueue[idx];
        try {
          const result = await entry.engine.sendFile(item.path);
          sendQueue.splice(sendQueue.indexOf(item), 1);
          if (result.ack && result.ack.ok !== false) {
            addListItem('send-list', '送信完了（' + entry.peerName + ' に保存済み' + (result.ack.hashOk === true ? '・中身そのまま一致確認済み' : '') + '）: ' + result.name + ' (' + P.formatBytes(result.size) + ')');
            notifyHidden('シュン転送: 送信完了', result.name + ' を' + entry.peerName + 'へ送りました');
          } else if (result.ack && result.ack.ok === false) {
            addListItem('send-list', '送信失敗: ' + result.name + ' — ' + (result.ack.reason || '相手が保存できませんでした'));
            notifyHidden('シュン転送: 送信失敗', result.name + ' — ' + (result.ack.reason || '相手が保存できませんでした'));
          } else {
            addListItem('send-list', '保存確認が取れませんでした: ' + result.name + '（相手の画面で確認してください）');
            notifyHidden('シュン転送: 保存確認が取れませんでした', result.name + '（相手の画面で確認してください）');
          }
        } catch (e) {
          const reason = e && e.message ? e.message : String(e);
          if (!entry.link.open || links.get(target) !== entry) {
            // The link dropped mid-send: keep the file queued so it is sent
            // again when the peer reconnects (the queue is drained then).
            addListItem('send-list', '接続が切れたため送信を中断しました。つながったらもう一度送ります: ' + item.path.split(/[\\/]/).pop());
            notifyHidden('シュン転送: 送信を中断', item.path.split(/[\\/]/).pop() + '（つながったら再送します）');
            break;
          }
          sendQueue.splice(sendQueue.indexOf(item), 1);
          addListItem('send-list', '送信失敗: ' + item.path + ' — ' + reason);
          notifyHidden('シュン転送: 送信失敗', item.path.split(/[\\/]/).pop() + ' — ' + reason);
        }
        refreshPeerStatus();
      }
    } finally {
      drainingTargets.delete(target);
      updateQueueStatus();
    }
  }
  function updateQueueStatus() {
    if (sendQueue.length) {
      setStatus('送信待ち: ' + sendQueue.length + '件（相手につながったら自動で送ります）', '');
    }
    refreshPeerStatus();
  }
  async function queuePaths(paths, target) {
    if (!paths || !paths.length) return;
    if (!target) {
      const decision = defaultDropTarget();
      if (decision.ambiguous) {
        // Several iPhones connected and no paired PC: never guess.
        setStatus('iPhoneが複数つながっているため、誤って送らないよう止めました。一覧の「このiPhoneへ送る」で宛先を選んでください', 'err');
        B.notify('シュン転送: 宛先を選んでください', 'iPhoneが複数つながっています。一覧から宛先を選んでください').catch(() => {});
        log('宛先が決められないためドロップを止めました（iPhone複数接続）');
        return;
      }
      target = decision.target;
    }
    let files = [];
    try { files = await B.expandPaths(paths); }
    catch (e) {
      setStatus('ファイルを確認できませんでした: ' + (e && e.message ? e.message : e), 'err');
      notifyHidden('シュン転送: 送信できませんでした', 'ファイルを確認できませんでした');
      return;
    }
    if (!files.length) {
      setStatus('送れるファイルがありませんでした', 'err');
      notifyHidden('シュン転送: 送信できませんでした', '送れるファイルがありませんでした');
      return;
    }
    for (const f of files) sendQueue.push({ path: f, target });
    log(files.length + '件を送信キューに入れました（宛先: ' + targetName(target) + '）');
    if (linkReady(target)) {
      notifyHidden('シュン転送: 送信開始', files.length + '件を' + targetName(target) + 'へ送ります');
    } else {
      // Offline: queue silently. Never pop the window open for this.
      notifyHidden('シュン転送: 送信待ち', targetName(target) + 'がオフラインのため ' + files.length + '件を送信待ちにしました。つながったら自動で送ります');
      setStatus(targetName(target) + 'がオフラインのため送信待ちにしました（つながったら自動で送ります）', '');
    }
    updateQueueStatus();
    drainQueue(target);
  }

  /* Files that run code when opened. Never auto-saved: the user always
     sees a confirmation, even from the paired PC / "always auto" mode. */
  const RISKY_EXT = /\.(exe|msi|bat|cmd|com|scr|pif|lnk|url|js|jse|vbs|vbe|wsf|wsh|hta|ps1|psm1|jar|reg|dll|cpl|msc|appx|msix)$/i;
  let confirmChain = Promise.resolve();

  function confirmReceive(meta, peerKind, peerName, entry) {
    if (entry && !entry.transferReady) return Promise.resolve(false);
    if (settings.paused) return Promise.resolve(false);
    const mode = settings.receiveMode || 'paired-auto';
    const risky = RISKY_EXT.test(meta.name);
    // A one-time QR room has no secret behind it (anyone with the code can
    // be the peer), so "always auto" never applies to it.
    if (!risky && mode === 'always-auto' && peerKind !== 'room') return Promise.resolve(true);
    if (!risky && mode === 'paired-auto' && peerKind === 'paired') return Promise.resolve(true);
    // Ask one at a time: a second request from another link waits for its
    // turn instead of overwriting (and stranding) the first dialog.
    const p = confirmChain.then(() => askConfirm(meta, peerName, risky));
    confirmChain = p.catch(() => {});
    return p;
  }
  function askConfirm(meta, peerName, risky) {
    return new Promise(resolve => {
      confirmResolve = resolve;
      $('confirm-text').textContent = (risky ? '【実行ファイルの可能性があります。心当たりがなければ受け取らないでください】 ' : '') + (peerName || '相手') + ' からファイル「' + meta.name + '」(' + P.formatBytes(meta.size) + ') を受け取りますか？保存先: ' + (settings.saveFolder || '未設定');
      $('confirm-overlay').style.display = 'flex';
      B.showWindow().catch(() => {});
      B.notify('シュン転送: 受信の確認', meta.name + ' を受け取りますか？').catch(() => {});
      setTimeout(() => {
        if (confirmResolve === resolve) {
          confirmResolve = null;
          $('confirm-overlay').style.display = 'none';
          resolve(false);
        }
      }, 60000);
    });
  }

  function sendHello(link, entry) {
    const msg = { t: 'native-hello', deviceId: settings.deviceId, name: settings.deviceName, native: true };
    if (entry && entry.authChallenge) msg.challenge = entry.authChallenge;
    link.send(JSON.stringify(msg));
  }
  function localSdp(entry) { return entry.link.pc.localDescription && entry.link.pc.localDescription.sdp; }
  function remoteSdp(entry) { return entry.link.pc.remoteDescription && entry.link.pc.remoteDescription.sdp; }
  /* Answer the peer's hello challenge with our secret proof, bound to
     both deviceIds and both DTLS fingerprints. */
  function answerHelloChallenge(entry, msg) {
    if (!entry.record || !P.isValidChallenge(msg.challenge)) return;
    const proof = P.helloAuth(entry.record.secret, {
      senderId: settings.deviceId, recipientId: entry.peerId,
      senderSdp: localSdp(entry), recipientSdp: remoteSdp(entry), challenge: msg.challenge
    });
    entry.link.send(JSON.stringify({ t: 'saved-auth', deviceId: settings.deviceId, proof }));
  }

  /* ---- control messages ---- */
  function handleControl(msg, entry) {
    if (msg.t === 'saved-auth') {
      if (!entry.record || entry.transferReady) return;
      const ok = msg.deviceId === entry.peerId && P.helloAuthOk(entry.record.secret, {
        senderId: entry.peerId, recipientId: settings.deviceId,
        senderSdp: remoteSdp(entry), recipientSdp: localSdp(entry),
        challenge: entry.authChallenge, proof: msg.proof
      });
      if (!ok) {
        log('覚えている相手の本人確認に失敗したため切断しました（証明なし／誤った証明）');
        entry.link.close();
        return;
      }
      entry.transferReady = true;
      entry.engine.setTransferReady(true);
      if (entry.authTimer) { clearTimeout(entry.authTimer); entry.authTimer = null; }
      log(entry.peerName + ' とつながりました（本人確認済み）');
      updateIphoneUI();
      refreshPeerStatus();
      drainQueue(entry.key);
      return;
    }
    if (msg.t === 'native-hello') {
      if (entry.kind === 'paired' || entry.kind === 'iphone') {
        if (!P.savedLinkHelloOk({ peerId: entry.peerId }, msg.deviceId)) {
          log('覚えている相手と違う端末から接続がありました。切断します');
          entry.link.close();
          return;
        }
        answerHelloChallenge(entry, msg);
      } else if (pairingFlow && entry.kind === 'room') {
        // Pin the first hello on the room link: a later hello (room or
        // saved link) must not swap the peer the user is verifying.
        if (pairingFlow.peerHello && pairingFlow.peerHello.deviceId !== msg.deviceId) {
          log('照合中の相手と違う端末の挨拶を無視しました');
          return;
        }
        pairingFlow.peerHello = msg;
        entry.peerId = msg.deviceId;
        entry.peerName = msg.name || '相手PC';
        showVerification(entry);
      } else {
        entry.peerId = msg.deviceId;
        entry.peerName = msg.name || entry.peerName;
      }
      return;
    }
    if (msg.t === 'iphone-hello') {
      if (entry.kind === 'iphone' || entry.kind === 'paired') {
        if (!P.savedLinkHelloOk({ peerId: entry.peerId }, msg.deviceId)) {
          log('覚えているiPhoneと違う端末から接続がありました。切断します');
          entry.link.close();
          return;
        }
        answerHelloChallenge(entry, msg);
      } else if (entry.kind === 'room') {
        entry.peerId = msg.deviceId;
        entry.peerName = msg.name || 'iPhone';
        log(entry.peerName + ' とつながりました');
        updateIphoneUI();
      }
      return;
    }
    if (msg.t === 'iphone-pair-request') {
      // Only inside the one-time QR room, and only from the iPhone that
      // already said hello on this link. Approval is still required.
      if (entry.kind !== 'room' || !entry.peerId || msg.deviceId !== entry.peerId) {
        log('不正なペアリング要求を無視しました');
        return;
      }
      const res = iphoneGate.request({ peerId: msg.deviceId, peerName: msg.name || entry.peerName, linkKind: entry.kind });
      if (!res.ok) {
        entry.link.send(JSON.stringify({ t: 'iphone-pair-rejected', reason: res.reason }));
        return;
      }
      showIphoneApprove(entry, res.pending);
      return;
    }
    if (msg.t === 'iphone-pair-saved') {
      log(entry.peerName + ' がこのPCを覚えました。次回からQRなしでつながります');
      setStatus(entry.peerName + ' がこのPCを覚えました。次回からQRなしでつながります', 'ok');
      return;
    }
    if (msg.t === 'iphone-unpair') {
      // Only on the authenticated saved link for that exact iPhone.
      // A room link or unauthenticated peer can never delete a pairing.
      if (!P.unpairMessageOk({ linkKind: entry.kind, authenticated: entry.transferReady, entryPeerId: entry.peerId, msgDeviceId: msg.deviceId })) {
        log('確認できない相手からの解除要求を無視しました');
        return;
      }
      if (P.findPairing(settings.iphonePairings, entry.peerId)) {
        removeIphonePairing(entry.peerId, false);
        log('iPhone側で解除されたため、覚えているiPhoneを削除しました');
      }
      return;
    }
    if (msg.t === 'native-pair-confirm' && pairingFlow && pairingFlow.role === 'host') {
      // Only from the hello-pinned guest on the room link.
      if (entry.kind !== 'room' || !pairingFlow.peerHello || msg.deviceId !== pairingFlow.peerHello.deviceId) {
        log('確認できない相手からの確定を無視しました');
        return;
      }
      pairingFlow.guestConfirmed = true;
      maybeFinishPairingAsHost(entry);
      return;
    }
    if (msg.t === 'native-pair') {
      // Room link only + local verification-code confirmation already
      // done + deviceId matches the hello peer + secret/pairId valid.
      // Anything else is discarded, never held for later.
      const record = P.acceptNativePairRecord({
        linkKind: entry.kind,
        role: pairingFlow && pairingFlow.role,
        selfConfirmed: !!(pairingFlow && pairingFlow.selfConfirmed),
        peerHelloId: pairingFlow && pairingFlow.peerHello && pairingFlow.peerHello.deviceId,
        msg
      });
      if (!record) {
        log('確認できないペアリング情報を無視しました（照合コード未確定か、相手が一致しません）');
        return;
      }
      settings.pairing = record;
      persist().then(() => {
        log('ペアリングが完了しました: ' + settings.pairing.peerName);
        setStatus('ペアリングが完了しました。以後は自動でつながります', 'ok');
        finishPairingFlow();
      });
      return;
    }
  }

  /* ---- iPhone remembered pairing (PC side) ---- */
  function verificationCodeFor(entry) {
    return P.verificationCode(
      entry.link.pc.localDescription && entry.link.pc.localDescription.sdp,
      entry.link.pc.remoteDescription && entry.link.pc.remoteDescription.sdp);
  }
  function showIphoneApprove(entry, pending) {
    $('iphone-approve-text').textContent = pending.peerName + ' がこのPCを覚えようとしています。iPhoneの画面と数字が同じか確認して、承認してください。承認すると次回からQRなしでこのiPhoneと送受信できます。';
    $('iphone-approve-code').textContent = verificationCodeFor(entry) || '----------';
    $('iphone-approve-box').style.display = 'block';
    $('iphone-approve-box').dataset.peerId = pending.peerId;
    B.showWindow().catch(() => {});
    B.notify('シュン転送: iPhoneの登録確認', pending.peerName + ' を覚えますか？画面で承認してください').catch(() => {});
    if (iphoneApproveTimer) clearTimeout(iphoneApproveTimer);
    iphoneApproveTimer = setTimeout(() => rejectIphonePairing('timeout'), 60000);
  }
  function hideIphoneApprove() {
    $('iphone-approve-box').style.display = 'none';
    if (iphoneApproveTimer) { clearTimeout(iphoneApproveTimer); iphoneApproveTimer = null; }
  }
  async function approveIphonePairing() {
    const peerId = $('iphone-approve-box').dataset.peerId;
    const approved = iphoneGate.approve(peerId); // null unless explicitly approved
    hideIphoneApprove();
    if (!approved) return;
    const entry = links.get('room');
    if (!entry || entry.peerId !== approved.peerId || !entry.link.open) {
      setStatus('iPhoneとの接続が切れているため登録できませんでした。QRからやり直してください', 'err');
      return;
    }
    if (P.pairingListFull(settings.iphonePairings, approved.peerId)) {
      entry.link.send(JSON.stringify({ t: 'iphone-pair-rejected', reason: 'full' }));
      setStatus('覚えられるiPhoneは' + P.PAIRING_MAX_RECORDS + '台までです。先に不要なiPhoneを解除してください', 'err');
      log('登録上限（' + P.PAIRING_MAX_RECORDS + '台）のため新しいiPhoneを覚えませんでした');
      return;
    }
    const secret = P.randomHex(32);
    const record = P.makePairingRecord(approved.peerId, approved.peerName, secret);
    if (!record) { setStatus('登録情報を作れませんでした', 'err'); return; }
    const upserted = P.tryUpsertPairing(settings.iphonePairings, record);
    if (!upserted.ok) {
      entry.link.send(JSON.stringify({ t: 'iphone-pair-rejected', reason: upserted.reason }));
      setStatus('覚えられるiPhoneは' + P.PAIRING_MAX_RECORDS + '台までです。先に不要なiPhoneを解除してください', 'err');
      return;
    }
    settings.iphonePairings = upserted.list;
    await persist();
    // The secret travels only over the encrypted data channel.
    entry.link.send(JSON.stringify({ t: 'iphone-pair', secret: record.secret, pairId: record.pairId, deviceId: settings.deviceId, name: settings.deviceName }));
    log('iPhoneを覚えました: ' + record.peerName + '（次回からQRなし）');
    setStatus(record.peerName + ' を覚えました。次回からQRなしでつながります', 'ok');
    startIphoneConnector(record);
    updateIphoneUI();
  }
  function rejectIphonePairing(reason) {
    const pending = iphoneGate.pending();
    iphoneGate.reject(pending && pending.peerId);
    hideIphoneApprove();
    const entry = links.get('room');
    if (entry && entry.link.open) entry.link.send(JSON.stringify({ t: 'iphone-pair-rejected', reason: reason || 'rejected' }));
    if (pending) log('iPhoneの登録を承認しませんでした: ' + pending.peerName);
  }
  function startIphoneConnector(record) {
    stopIphoneConnector(record.peerId);
    const state = { connector: null, online: false };
    const connector = new S.PairConnector(
      { deviceId: settings.deviceId, deviceName: settings.deviceName, pairing: record },
      {
        onPresence: online => {
          state.online = online || linkOpen('iphone:' + record.peerId);
          updateIphoneUI();
          refreshPeerStatus();
        },
        onLink: link => {
          state.online = true;
          const entry = registerLink('iphone:' + record.peerId, link, 'iphone', record.peerId, record.peerName, record);
          sendHello(link, entry);
          log(record.peerName + ' と接続しました。本人確認が終わるまで送受信は待ちます');
          updateIphoneUI();
          // Queue drains only after the hello proof verifies.
        },
        onError: e => log('iPhone接続でエラー: ' + (e && e.message ? e.message : e))
      });
    state.connector = connector;
    iphoneConnectors.set(record.peerId, state);
    connector.start();
  }
  function stopIphoneConnector(peerId) {
    const state = iphoneConnectors.get(peerId);
    if (state) {
      state.connector.stop();
      iphoneConnectors.delete(peerId);
    }
    unregisterLink('iphone:' + peerId);
  }
  function startAllIphoneConnectors() {
    for (const record of settings.iphonePairings || []) startIphoneConnector(record);
  }
  async function removeIphonePairing(peerId, notifyPeer) {
    const entry = links.get('iphone:' + peerId);
    if (notifyPeer && entry && entry.link.open && entry.transferReady) {
      entry.link.send(JSON.stringify({ t: 'iphone-unpair', deviceId: settings.deviceId }));
    }
    stopIphoneConnector(peerId);
    settings.iphonePairings = P.removePairing(settings.iphonePairings, peerId);
    await persist();
    updateIphoneUI();
    refreshPeerStatus();
  }
  function updateIphoneUI() {
    const list = $('iphone-list');
    if (!list || !settings) return;
    list.innerHTML = '';
    const records = settings.iphonePairings || [];
    if (!records.length) {
      const li = document.createElement('li');
      li.textContent = '覚えているiPhoneはありません（初回は下のQRから）';
      list.appendChild(li);
      return;
    }
    for (const record of records) {
      const state = iphoneConnectors.get(record.peerId);
      const connected = linkReady('iphone:' + record.peerId);
      const confirming = !connected && linkOpen('iphone:' + record.peerId);
      const online = connected || confirming || !!(state && state.online);
      const li = document.createElement('li');
      const label = document.createElement('span');
      label.textContent = record.peerName + '（' + (connected ? '接続中' : confirming ? '本人確認中' : online ? 'オンライン' : 'オフライン') + '）';
      li.appendChild(label);
      const sendBtn = document.createElement('button');
      sendBtn.textContent = 'このiPhoneへ送る';
      sendBtn.disabled = !connected;
      sendBtn.title = connected ? '' : 'iPhoneでシュン転送を開いて、このPCをタップしてもらってください';
      sendBtn.addEventListener('click', async () => {
        const files = await B.pickFiles().catch(() => []);
        if (files && files.length) queuePaths(files, 'iphone:' + record.peerId);
      });
      li.appendChild(sendBtn);
      const removeBtn = document.createElement('button');
      removeBtn.textContent = '解除';
      removeBtn.addEventListener('click', () => {
        removeIphonePairing(record.peerId, true);
        log('iPhoneの登録を解除しました: ' + record.peerName + '（相手側の記録は相手で解除してください。接続中なら自動で伝わります）');
        setStatus(record.peerName + ' を解除しました。相手側の記録は相手で解除してください（接続中なら自動で伝わります）', '');
      });
      li.appendChild(removeBtn);
      list.appendChild(li);
    }
  }

  /* ---- PC<->PC first pairing ---- */
  function showVerification(entry) {
    $('verify-code').textContent = verificationCodeFor(entry) || '----------';
    $('verify-box').style.display = 'block';
    setStatus('相手とつながりました。両方の画面の数字が同じか確認してください', '');
  }
  async function maybeFinishPairingAsHost(entry) {
    if (!pairingFlow || !pairingFlow.hostConfirmed || !pairingFlow.guestConfirmed || !pairingFlow.peerHello) return;
    // Mint the secret once: a repeated confirm must not replace it after it
    // was already handed to the guest.
    if (pairingFlow.finished) return;
    pairingFlow.finished = true;
    const secret = P.randomHex(32);
    const pairId = P.pairIdFromSecret(secret);
    settings.pairing = { peerId: pairingFlow.peerHello.deviceId, peerName: pairingFlow.peerHello.name || '相手PC', secret, pairId };
    await persist();
    entry.link.send(JSON.stringify({ t: 'native-pair', secret, pairId, deviceId: settings.deviceId, name: settings.deviceName }));
    log('ペアリングが完了しました: ' + settings.pairing.peerName);
    setStatus('ペアリングが完了しました。以後は自動でつながります', 'ok');
    setTimeout(finishPairingFlow, 600);
  }
  function finishPairingFlow() {
    pairingFlow = null;
    $('verify-box').style.display = 'none';
    $('pair-host-box').style.display = 'none';
    if (roomSession) { roomSession.stop(); roomSession = null; }
    updatePairUI();
    startPairConnector();
  }
  function stopRoomSession() {
    if (roomSession) { roomSession.stop(); roomSession = null; }
    pairingFlow = null;
    iphoneGate.reject();
    hideIphoneApprove();
    $('verify-box').style.display = 'none';
    $('pair-host-box').style.display = 'none';
    $('room-host-box').style.display = 'none';
  }
  async function startPairHost() {
    stopRoomSession();
    pairingFlow = { role: 'host', selfConfirmed: false, hostConfirmed: false, guestConfirmed: false, peerHello: null };
    setStatus('ペアリング用の中継に接続しています…', '');
    try {
      const session = await S.startRoomHost({
        onOpen: link => { const entry = registerLink('room', link, 'room', '', '相手PC'); sendHello(link, entry); setStatus('相手PCが入りました。照合コードを確認してください', ''); },
        onExpire: () => { setStatus('ペアリングコードの有効期限（5分）が切れました。もう一度表示してください', 'err'); $('pair-host-box').style.display = 'none'; pairingFlow = null; },
        onError: e => setStatus('エラー: ' + (e && e.message ? e.message : e), 'err')
      });
      roomSession = { stop: session.stop, kind: 'host', purpose: 'pair' };
      $('pair-code-display').textContent = session.roomCode;
      $('pair-host-box').style.display = 'block';
      setStatus('相手PCでこのコードを入力してください', '');
    } catch (e) {
      pairingFlow = null;
      setStatus('中継に接続できませんでした: ' + (e && e.message ? e.message : e), 'err');
    }
  }
  async function startPairJoin() {
    const code = $('pair-code-input').value;
    stopRoomSession();
    pairingFlow = { role: 'guest', selfConfirmed: false, hostConfirmed: false, guestConfirmed: false, peerHello: null };
    setStatus('相手PCの部屋に入っています…', '');
    try {
      const session = await S.joinRoom(code, -1, {
        onOpen: link => { const entry = registerLink('room', link, 'room', '', '相手PC'); sendHello(link, entry); setStatus('つながりました。照合コードを確認してください', ''); },
        onError: e => setStatus('エラー: ' + (e && e.message ? e.message : e), 'err')
      });
      roomSession = { stop: session.stop, kind: 'guest', purpose: 'pair' };
    } catch (e) {
      pairingFlow = null;
      setStatus(e && e.message ? e.message : '相手が見つかりませんでした', 'err');
    }
  }
  function startPairConnector() {
    if (!settings.pairing) return;
    if (pairConnector) pairConnector.stop();
    pairConnector = new S.PairConnector(settings, {
      onPresence: online => {
        pairOnline = online || linkOpen('paired');
        refreshPeerStatus();
      },
      onLink: link => {
        pairOnline = true;
        const entry = registerLink('paired', link, 'paired', settings.pairing.peerId, settings.pairing.peerName, settings.pairing);
        sendHello(link, entry);
        log('相手PCと接続しました。本人確認が終わるまで送受信は待ちます: ' + settings.pairing.peerName);
        // Queue drains only after the hello proof verifies.
      },
      onError: e => log('接続でエラー: ' + (e && e.message ? e.message : e))
    });
    pairConnector.start();
  }

  /* ---- iPhone one-time QR room (first contact / temporary) ---- */
  function showQR(text) {
    const el = $('room-qr');
    try {
      const qr = qrcode(0, 'L');
      qr.addData(text);
      qr.make();
      el.innerHTML = qr.createSvgTag({ cellSize: 6, margin: 8, scalable: true });
    } catch (e) {
      el.innerHTML = '<p class="note">QRを作れませんでした。部屋コードを入力してもらってください。</p>';
    }
  }
  async function startIphoneReceive() {
    stopRoomSession();
    setStatus('中継に接続しています…', '');
    try {
      const session = await S.startRoomHost({
        onOpen: link => { const entry = registerLink('room', link, 'room', '', 'iPhone'); sendHello(link, entry); setStatus('iPhoneとつながりました。ファイルが届くのを待っています', 'ok'); },
        onExpire: () => { setStatus('部屋の有効期限（5分）が切れました。もう一度QRを表示してください', 'err'); $('room-host-box').style.display = 'none'; roomSession = null; },
        onError: e => setStatus('エラー: ' + (e && e.message ? e.message : e), 'err')
      });
      roomSession = { stop: session.stop, kind: 'host', purpose: 'iphone' };
      $('room-code-display').textContent = session.roomCode;
      showQR(session.url);
      $('room-host-box').style.display = 'block';
      setStatus('iPhoneの標準カメラでQRを読んでください', '');
    } catch (e) {
      setStatus('中継に接続できませんでした: ' + (e && e.message ? e.message : e), 'err');
    }
  }
  async function startIphoneSend() {
    const code = $('room-code-input').value;
    stopRoomSession();
    setStatus('iPhoneの部屋に入っています…', '');
    try {
      const session = await S.joinRoom(code, -1, {
        onOpen: link => { const entry = registerLink('room', link, 'room', '', 'iPhone'); sendHello(link, entry); setStatus('iPhoneとつながりました。送るファイルを選んでください', 'ok'); drainQueue('room'); },
        onError: e => setStatus('エラー: ' + (e && e.message ? e.message : e), 'err')
      });
      roomSession = { stop: session.stop, kind: 'guest', purpose: 'iphone' };
    } catch (e) {
      setStatus(e && e.message ? e.message : '相手が見つかりませんでした', 'err');
    }
  }

  function updatePairUI() {
    const paired = !!settings.pairing;
    $('pair-status').textContent = paired
      ? ('ペアリング済み: ' + settings.pairing.peerName + '（自動でつながります）')
      : 'ペアリングされていません。相手PCでもシュン転送を開いて、コードを合わせてください';
    $('pair-actions').style.display = paired ? 'none' : 'block';
    $('btn-pair-reset').style.display = paired ? 'inline-block' : 'none';
  }
  function updateSettingsUI() {
    $('set-name').value = settings.deviceName || '';
    $('save-folder-label').textContent = settings.saveFolder || '未設定';
    $('set-receive-mode').value = settings.receiveMode || 'paired-auto';
    $('set-paused').checked = !!settings.paused;
  }
  async function loadDataPaths() {
    try {
      const paths = await B.getDataPaths();
      $('data-path-label').textContent = paths.settingsPath || paths.configDir || '取得できませんでした';
    } catch (e) {
      $('data-path-label').textContent = '取得できませんでした';
    }
  }
  function disarmClearData() {
    clearDataArmed = false;
    if (clearDataTimer) { clearTimeout(clearDataTimer); clearDataTimer = null; }
    const btn = $('btn-clear-data');
    btn.textContent = '設定データを削除する';
    btn.classList.remove('armed');
    $('btn-clear-data-cancel').style.display = 'none';
    $('clear-data-note').style.display = 'none';
  }
  async function doClearSettingsData() {
    disarmClearData();
    if (pairConnector) { pairConnector.stop(); pairConnector = null; }
    pairOnline = false;
    for (const peerId of Array.from(iphoneConnectors.keys())) stopIphoneConnector(peerId);
    stopRoomSession();
    for (const key of Array.from(links.keys())) unregisterLink(key);
    sendQueue = [];
    if (confirmResolve) {
      const r = confirmResolve;
      confirmResolve = null;
      $('confirm-overlay').style.display = 'none';
      r(false);
    }
    try {
      const result = await B.clearSettingsData();
      settings = result.settings;
      settings.iphonePairings = [];
      if (!settings.deviceId) settings.deviceId = P.randomHex(16);
      await persist();
      $('set-autostart').checked = false;
      $('setup-card').style.display = 'block';
      $('setup-name').value = '';
      $('setup-folder-label').textContent = '未選択';
      $('setup-done').disabled = true;
      updateSettingsUI();
      updatePairUI();
      updateIphoneUI();
      refreshPeerStatus();
      setStatus('設定データを削除しました。保存フォルダのファイルは残っています', 'ok');
      log('設定データを削除しました（ペアリング解除・自動起動停止）');
      loadDataPaths();
    } catch (e) {
      setStatus('設定データを削除できませんでした: ' + (e && e.message ? e.message : e), 'err');
    }
  }

  function wireEvents() {
    $('setup-pick-folder').addEventListener('click', async () => {
      const folder = await B.pickSaveFolder().catch(() => null);
      if (folder) {
        settings.saveFolder = folder;
        $('setup-folder-label').textContent = folder;
        $('setup-done').disabled = !$('setup-name').value.trim();
      }
    });
    $('setup-name').addEventListener('input', () => {
      $('setup-done').disabled = !(settings.saveFolder && $('setup-name').value.trim());
    });
    $('setup-done').addEventListener('click', async () => {
      settings.deviceName = $('setup-name').value.trim();
      settings.autostart = true;
      await persist();
      await B.setAutostart(true).catch(() => {});
      $('setup-card').style.display = 'none';
      updateSettingsUI();
      $('set-autostart').checked = true;
      setStatus('設定が終わりました。相手PCとペアリングしてください', 'ok');
      log('初回設定が完了しました（保存先: ' + settings.saveFolder + '）');
    });
    $('btn-pair-host').addEventListener('click', startPairHost);
    $('btn-pair-join').addEventListener('click', startPairJoin);
    $('btn-verify-ok').addEventListener('click', () => {
      const entry = links.get('room');
      if (!pairingFlow || !entry) return;
      pairingFlow.selfConfirmed = true;
      if (pairingFlow.role === 'host') {
        pairingFlow.hostConfirmed = true;
        setStatus('相手側の確定を待っています…', '');
        maybeFinishPairingAsHost(entry);
      } else {
        pairingFlow.guestConfirmed = true;
        entry.engine.sendControl({ t: 'native-pair-confirm', deviceId: settings.deviceId });
        setStatus('確定しました。相手側の確定を待っています…', '');
      }
      $('verify-box').style.display = 'none';
    });
    $('btn-verify-ng').addEventListener('click', () => {
      stopRoomSession();
      setStatus('ペアリングを中止しました。数字が違う場合は、別の相手とつながっている可能性があります', 'err');
    });
    $('btn-pair-reset').addEventListener('click', async () => {
      if (pairConnector) { pairConnector.stop(); pairConnector = null; }
      pairOnline = false;
      unregisterLink('paired');
      settings.pairing = null;
      await persist();
      updatePairUI();
      refreshPeerStatus();
      log('ペアリングを解除しました');
    });
    $('btn-iphone-approve').addEventListener('click', approveIphonePairing);
    $('btn-iphone-reject').addEventListener('click', () => rejectIphonePairing('rejected'));
    $('btn-pick-files').addEventListener('click', async () => {
      const files = await B.pickFiles().catch(() => []);
      if (files && files.length) queuePaths(files, linkReady('room') ? 'room' : undefined);
    });
    $('btn-open-folder').addEventListener('click', () => B.openSaveFolder().catch(e => setStatus('フォルダを開けませんでした: ' + (e && e.message ? e.message : e), 'err')));
    $('btn-room-host').addEventListener('click', startIphoneReceive);
    $('btn-room-join').addEventListener('click', startIphoneSend);
    $('btn-change-folder').addEventListener('click', async () => {
      const folder = await B.pickSaveFolder().catch(() => null);
      if (folder) { settings.saveFolder = folder; await persist(); updateSettingsUI(); log('保存先フォルダを変更しました: ' + folder); }
    });
    $('btn-save-settings').addEventListener('click', async () => {
      settings.deviceName = $('set-name').value.trim() || settings.deviceName;
      settings.receiveMode = $('set-receive-mode').value;
      settings.paused = $('set-paused').checked;
      settings.autostart = $('set-autostart').checked;
      await persist();
      await B.setAutostart(settings.autostart).catch(() => {});
      setStatus('設定を保存しました', 'ok');
      log('設定を保存しました');
    });
    $('btn-clear-data').addEventListener('click', () => {
      if (!clearDataArmed) {
        clearDataArmed = true;
        const btn = $('btn-clear-data');
        btn.textContent = '本当に削除する';
        btn.classList.add('armed');
        $('btn-clear-data-cancel').style.display = 'inline-block';
        $('clear-data-note').style.display = 'block';
        clearDataTimer = setTimeout(disarmClearData, 10000);
        return;
      }
      doClearSettingsData();
    });
    $('btn-clear-data-cancel').addEventListener('click', disarmClearData);
    $('btn-confirm-ok').addEventListener('click', () => {
      $('confirm-overlay').style.display = 'none';
      if (confirmResolve) { const r = confirmResolve; confirmResolve = null; r(true); }
    });
    $('btn-confirm-ng').addEventListener('click', () => {
      $('confirm-overlay').style.display = 'none';
      if (confirmResolve) { const r = confirmResolve; confirmResolve = null; r(false); }
    });
    // Window drag & drop (Tauri native drag-drop gives file paths).
    B.listen('tauri://drag-drop', payload => {
      document.body.classList.remove('dragging');
      const paths = (payload && payload.paths) || [];
      if (paths.length) queuePaths(paths);
    });
    B.listen('tauri://drag-enter', () => document.body.classList.add('dragging'));
    B.listen('tauri://drag-leave', () => document.body.classList.remove('dragging'));
    // Desktop-icon drop: second instance forwards argv paths. The window
    // stays hidden; queuePaths reports via toast/tray only.
    B.listen('drop-paths', payload => {
      const paths = (payload && payload.paths) || [];
      if (paths.length) queuePaths(paths);
    });
    B.listen('tray-pause-changed', async payload => {
      settings.paused = !!(payload && payload.paused);
      $('set-paused').checked = settings.paused;
      log(settings.paused ? '受信を一時停止しました（トレイメニュー）' : '受信を再開しました（トレイメニュー）');
    });
  }

  async function init() {
    wireEvents();
    try {
      settings = await B.getSettings();
    } catch (e) {
      setStatus('設定を読み込めませんでした: ' + (e && e.message ? e.message : e), 'err');
      settings = { deviceId: '', deviceName: '', saveFolder: '', receiveMode: 'paired-auto', autostart: true, paused: false, pairing: null, iphonePairings: [] };
    }
    settings.iphonePairings = P.sanitizePairingList(settings.iphonePairings);
    if (!settings.deviceId) {
      settings.deviceId = P.randomHex(16);
      await persist();
    }
    const autostart = await B.getAutostart().catch(() => settings.autostart);
    $('set-autostart').checked = !!autostart;
    // Re-register so existing installs pick up the --autostart argument
    // (login launch then stays in the tray instead of opening the window).
    if (autostart) B.setAutostart(true).catch(() => {});
    if (!settings.saveFolder || !settings.deviceName) {
      $('setup-card').style.display = 'block';
      $('setup-name').value = settings.deviceName || '';
      if (settings.saveFolder) $('setup-folder-label').textContent = settings.saveFolder;
    }
    updateSettingsUI();
    updatePairUI();
    updateIphoneUI();
    refreshPeerStatus();
    loadDataPaths();
    if (settings.pairing) startPairConnector();
    startAllIphoneConnectors();
    log('シュン転送を起動しました');
    // Files dropped on the desktop icon before the window finished loading
    // (app was not running): queue and send from the tray, no window.
    const pending = await B.takePendingPaths().catch(() => []);
    if (pending && pending.length) queuePaths(pending);
  }

  document.addEventListener('DOMContentLoaded', init);
})();
