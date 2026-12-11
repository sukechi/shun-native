/* Shun Transfer native app coordinator (Phase 1). */
(function () {
  'use strict';
  const P = window.ShunProtocol;
  const S = window.ShunSignaling;
  const B = window.ShunBridge;
  const $ = id => document.getElementById(id);

  let settings = null;
  let engine = null;
  let pairConnector = null;
  let pairLink = null;
  let roomSession = null; // {stop(), kind:'host'|'guest', purpose:'pair'|'iphone'}
  let sendQueue = [];
  let draining = false;
  let pairingFlow = null; // {role:'host'|'guest', hostConfirmed, guestConfirmed, peerHello}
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

  function setPeerStatus(state, text) {
    $('peer-dot').className = 'dot ' + (state === 'online' ? 'green' : state === 'busy' ? 'amber' : 'gray');
    $('peer-text').textContent = text;
    B.setTrayStatus(state, 'シュン転送: ' + text).catch(() => {});
  }

  async function persist() {
    await B.saveSettings(settings);
  }

  function attachEngine(link, kind) {
    engine.attach(link, kind);
    link.hooks.onMessage = data => engine.onMessage(data);
    const prevClose = link.hooks.onClose;
    link.hooks.onClose = l => {
      if (engine.link === l) {
        engine.detach();
        if (pairLink && pairLink.open && l !== pairLink) attachEngine(pairLink, 'paired');
      }
      if (prevClose) prevClose(l);
    };
  }

  async function drainQueue() {
    if (draining) return;
    draining = true;
    try {
      while (sendQueue.length && engine.link && engine.link.open) {
        const item = sendQueue[0];
        try {
          const result = await engine.sendFile(item.path);
          sendQueue.shift();
          if (result.ack && result.ack.ok !== false) {
            addListItem('send-list', '送信完了（相手の保存フォルダに保存済み' + (result.ack.hashOk === true ? '・中身そのまま一致確認済み' : '') + '）: ' + result.name + ' (' + P.formatBytes(result.size) + ')');
          } else if (result.ack && result.ack.ok === false) {
            addListItem('send-list', '送信失敗: ' + result.name + ' — ' + (result.ack.reason || '相手が保存できませんでした'));
          } else {
            addListItem('send-list', '保存確認が取れませんでした: ' + result.name + '（相手の画面で確認してください）');
          }
        } catch (e) {
          sendQueue.shift();
          addListItem('send-list', '送信失敗: ' + item.path + ' — ' + (e && e.message ? e.message : e));
        }
        updateQueueStatus();
      }
    } finally {
      draining = false;
      updateQueueStatus();
    }
  }
  function updateQueueStatus() {
    if (sendQueue.length) {
      setStatus('送信待ち: ' + sendQueue.length + '件（相手につながったら自動で送ります）', '');
      setPeerStatus(engine.link && engine.link.open ? 'busy' : 'offline', engine.link && engine.link.open ? '送信中' : '相手オフライン（送信待ち ' + sendQueue.length + '件）');
    }
  }
  async function queuePaths(paths) {
    if (!paths || !paths.length) return;
    let files = [];
    try { files = await B.expandPaths(paths); }
    catch (e) { setStatus('ファイルを確認できませんでした: ' + (e && e.message ? e.message : e), 'err'); return; }
    if (!files.length) { setStatus('送れるファイルがありませんでした', 'err'); return; }
    for (const f of files) sendQueue.push({ path: f });
    log(files.length + '件を送信キューに入れました');
    updateQueueStatus();
    drainQueue();
  }

  function confirmReceive(meta, peerKind) {
    if (settings.paused) return Promise.resolve(false);
    const mode = settings.receiveMode || 'paired-auto';
    if (mode === 'always-auto') return Promise.resolve(true);
    if (mode === 'paired-auto' && peerKind === 'paired') return Promise.resolve(true);
    return new Promise(resolve => {
      confirmResolve = resolve;
      $('confirm-text').textContent = 'ファイル「' + meta.name + '」(' + P.formatBytes(meta.size) + ') を受け取りますか？保存先: ' + (settings.saveFolder || '未設定');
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

  function makeEngine() {
    engine = new window.ShunTransfer.TransferEngine(B, {
      log,
      confirmReceive,
      onSendProgress: p => {
        $('send-progress-wrap').style.display = 'block';
        updateBar('send-bar', p.size ? p.sent / p.size * 100 : 100);
        $('send-label').textContent = (p.phase === 'hash' ? '中身を確認しています: ' : '送信中: ') + p.name + ' ' + P.formatBytes(p.sent) + ' / ' + P.formatBytes(p.size) + (p.startedAt ? P.progressSuffix(p.sent, p.size, p.startedAt) : '');
        setPeerStatus('busy', '送信中: ' + p.name);
      },
      onSendDone: () => {
        $('send-label').textContent = sendQueue.length ? '次のファイルを送ります…' : '送信が終わりました';
        setPeerStatus('online', settings.pairing ? ('相手オンライン: ' + settings.pairing.peerName) : '接続中');
      },
      onRecvProgress: p => {
        $('recv-progress-wrap').style.display = 'block';
        updateBar('recv-bar', p.meta.size ? p.received / p.meta.size * 100 : 100);
        $('recv-label').textContent = '受信中: ' + p.meta.name + ' ' + P.formatBytes(p.received) + ' / ' + P.formatBytes(p.meta.size) + (p.startedAt ? P.progressSuffix(p.received, p.meta.size, p.startedAt) : '');
        setPeerStatus('busy', '受信中: ' + p.meta.name);
      },
      onRecvDone: r => {
        $('recv-label').textContent = r.ok ? ('受信完了: ' + r.meta.name + '（' + r.note + '）') : ('受信失敗: ' + r.meta.name + ' — ' + r.reason);
        addListItem('recv-list', r.ok
          ? ('保存しました: ' + (r.savedName || r.meta.name) + ' (' + P.formatBytes(r.meta.size) + ') — ' + r.note)
          : ('受信失敗: ' + r.meta.name + ' — ' + r.reason));
        if (r.ok) B.notify('シュン転送: 受信完了', r.meta.name + ' を保存しました（' + r.note + '）').catch(() => {});
        setPeerStatus('online', settings.pairing ? ('相手オンライン: ' + settings.pairing.peerName) : '接続中');
      },
      onControl: (msg, link) => handleControl(msg, link)
    });
  }

  function sendHello(link) {
    link.send(JSON.stringify({ t: 'native-hello', deviceId: settings.deviceId, name: settings.deviceName, native: true }));
  }

  function handleControl(msg, link) {
    if (msg.t === 'native-hello') {
      if (pairingFlow) {
        pairingFlow.peerHello = msg;
        showVerification(link);
      } else if (settings.pairing) {
        if (msg.deviceId !== settings.pairing.peerId) {
          log('ペアリング相手と違う端末から接続がありました。切断します');
          link.close();
        }
      }
      return;
    }
    if (msg.t === 'native-pair-confirm' && pairingFlow && pairingFlow.role === 'host') {
      pairingFlow.guestConfirmed = true;
      maybeFinishPairingAsHost(link);
      return;
    }
    if (msg.t === 'native-pair' && pairingFlow && pairingFlow.role === 'guest') {
      settings.pairing = { peerId: msg.deviceId, peerName: msg.name || '相手PC', secret: msg.secret, pairId: msg.pairId };
      persist().then(() => {
        log('ペアリングが完了しました: ' + settings.pairing.peerName);
        setStatus('ペアリングが完了しました。以後は自動でつながります', 'ok');
        finishPairingFlow();
      });
      return;
    }
  }

  function showVerification(link) {
    const code = P.verificationCode(link.pc.localDescription && link.pc.localDescription.sdp, link.pc.remoteDescription && link.pc.remoteDescription.sdp);
    $('verify-code').textContent = code || '------';
    $('verify-box').style.display = 'block';
    setStatus('相手とつながりました。両方の画面の数字が同じか確認してください', '');
  }

  async function maybeFinishPairingAsHost(link) {
    if (!pairingFlow || !pairingFlow.hostConfirmed || !pairingFlow.guestConfirmed || !pairingFlow.peerHello) return;
    const secret = P.randomHex(32);
    const pairId = P.pairIdFromSecret(secret);
    settings.pairing = { peerId: pairingFlow.peerHello.deviceId, peerName: pairingFlow.peerHello.name || '相手PC', secret, pairId };
    await persist();
    link.send(JSON.stringify({ t: 'native-pair', secret, pairId, deviceId: settings.deviceId, name: settings.deviceName }));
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
    $('verify-box').style.display = 'none';
    $('pair-host-box').style.display = 'none';
    $('room-host-box').style.display = 'none';
  }

  async function startPairHost() {
    stopRoomSession();
    pairingFlow = { role: 'host', hostConfirmed: false, guestConfirmed: false, peerHello: null };
    setStatus('ペアリング用の中継に接続しています…', '');
    try {
      const session = await S.startRoomHost({
        onOpen: link => { attachEngine(link, 'room'); sendHello(link); setStatus('相手PCが入りました。照合コードを確認してください', ''); },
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
    pairingFlow = { role: 'guest', hostConfirmed: false, guestConfirmed: false, peerHello: null };
    setStatus('相手PCの部屋に入っています…', '');
    try {
      const session = await S.joinRoom(code, -1, {
        onOpen: link => { attachEngine(link, 'room'); sendHello(link); setStatus('つながりました。照合コードを確認してください', ''); },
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
        if (!roomSession) setPeerStatus(online ? 'online' : 'offline', online ? ('相手オンライン: ' + settings.pairing.peerName) : ('相手オフライン: ' + settings.pairing.peerName));
      },
      onLink: link => {
        pairLink = link;
        if (!roomSession) attachEngine(link, 'paired');
        sendHello(link);
        setPeerStatus('online', '相手オンライン: ' + settings.pairing.peerName);
        log('相手PCとつながりました: ' + settings.pairing.peerName);
        drainQueue();
      },
      onMessage: () => {},
      onError: e => log('接続でエラー: ' + (e && e.message ? e.message : e))
    });
    // PairConnector routes messages through onMessage hook of PeerLink; wire
    // them into the engine by overriding after link creation.
    const origOnLink = pairConnector.hooks.onLink;
    pairConnector.hooks.onLink = link => {
      origOnLink(link);
      link.hooks.onMessage = data => engine.onMessage(data);
      link.hooks.onClose = () => {
        if (engine.link === link) engine.detach();
        if (pairLink === link) pairLink = null;
        setPeerStatus('offline', '相手オフライン: ' + settings.pairing.peerName);
      };
    };
    pairConnector.start();
  }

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
        onOpen: link => { attachEngine(link, 'room'); sendHello(link); setStatus('iPhoneとつながりました。ファイルが届くのを待っています', 'ok'); },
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
        onOpen: link => { attachEngine(link, 'room'); sendHello(link); setStatus('iPhoneとつながりました。送るファイルを選んでください', 'ok'); drainQueue(); },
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
    // Cut every live connection first so nothing keeps using the old
    // pairing or save folder after the reset.
    if (pairConnector) { pairConnector.stop(); pairConnector = null; }
    pairLink = null;
    stopRoomSession();
    sendQueue = [];
    if (engine) engine.detach();
    if (confirmResolve) {
      const r = confirmResolve;
      confirmResolve = null;
      $('confirm-overlay').style.display = 'none';
      r(false);
    }
    try {
      const result = await B.clearSettingsData();
      settings = result.settings;
      if (!settings.deviceId) settings.deviceId = P.randomHex(16);
      await persist();
      $('set-autostart').checked = false;
      $('setup-card').style.display = 'block';
      $('setup-name').value = '';
      $('setup-folder-label').textContent = '未選択';
      $('setup-done').disabled = true;
      updateSettingsUI();
      updatePairUI();
      setPeerStatus('offline', 'はじめの設定をしてください');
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
      if (!pairingFlow || !engine.link) return;
      if (pairingFlow.role === 'host') {
        pairingFlow.hostConfirmed = true;
        setStatus('相手側の確定を待っています…', '');
        maybeFinishPairingAsHost(engine.link);
      } else {
        engine.sendControl({ t: 'native-pair-confirm' });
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
      settings.pairing = null;
      await persist();
      updatePairUI();
      setPeerStatus('offline', 'ペアリングされていません');
      log('ペアリングを解除しました');
    });
    $('btn-pick-files').addEventListener('click', async () => {
      const files = await B.pickFiles().catch(() => []);
      if (files && files.length) queuePaths(files);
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
    // Desktop-icon drop: second instance forwards argv paths.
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
    makeEngine();
    wireEvents();
    try {
      settings = await B.getSettings();
    } catch (e) {
      setStatus('設定を読み込めませんでした: ' + (e && e.message ? e.message : e), 'err');
      settings = { deviceId: '', deviceName: '', saveFolder: '', receiveMode: 'paired-auto', autostart: true, paused: false, pairing: null };
    }
    if (!settings.deviceId) {
      settings.deviceId = P.randomHex(16);
      await persist();
    }
    const autostart = await B.getAutostart().catch(() => settings.autostart);
    $('set-autostart').checked = !!autostart;
    if (!settings.saveFolder || !settings.deviceName) {
      $('setup-card').style.display = 'block';
      $('setup-name').value = settings.deviceName || '';
      if (settings.saveFolder) $('setup-folder-label').textContent = settings.saveFolder;
      setPeerStatus('offline', 'はじめの設定をしてください');
    } else {
      setPeerStatus('offline', settings.pairing ? ('相手オフライン: ' + settings.pairing.peerName) : 'ペアリングされていません');
    }
    updateSettingsUI();
    updatePairUI();
    loadDataPaths();
    if (settings.pairing) startPairConnector();
    log('シュン転送を起動しました');
    // Files dropped on the desktop icon before the window finished loading.
    const pending = await B.takePendingPaths().catch(() => []);
    if (pending && pending.length) queuePaths(pending);
  }

  document.addEventListener('DOMContentLoaded', init);
})();
