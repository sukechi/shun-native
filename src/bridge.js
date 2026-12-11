/* Rust bridge: all file I/O, settings, tray and OS integration go through
   Tauri commands so large files stream without entering JS memory. */
(function () {
  'use strict';
  const T = (typeof window !== 'undefined' && window.__TAURI__) || null;
  function invoke(cmd, args, options) {
    if (!T) return Promise.reject(new Error('Tauri環境ではありません'));
    return T.core.invoke(cmd, args, options);
  }
  function listen(event, handler) {
    if (!T) return Promise.resolve(() => {});
    return T.event.listen(event, e => handler(e.payload));
  }
  const bridge = {
    available: !!T,
    getSettings: () => invoke('get_settings'),
    saveSettings: settings => invoke('save_settings', { settings }),
    getDataPaths: () => invoke('get_data_paths'),
    clearSettingsData: () => invoke('clear_settings_data'),
    pickSaveFolder: () => invoke('pick_save_folder'),
    pickFiles: () => invoke('pick_files'),
    expandPaths: paths => invoke('expand_paths', { paths }),
    fileInfo: path => invoke('file_info', { path }),
    readChunk: async (path, offset, length) => {
      const buf = await invoke('read_chunk', { path, offset, length });
      return buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    },
    recvBegin: name => invoke('recv_begin', { name }),
    recvWrite: (recvId, bytes) => invoke('recv_write', bytes, { headers: { 'x-recv-id': recvId } }),
    recvFinish: (recvId, expectedSha256, declaredSize) => invoke('recv_finish', { recvId, expectedSha256, declaredSize }),
    recvAbort: recvId => invoke('recv_abort', { recvId }),
    openSaveFolder: () => invoke('open_save_folder'),
    notify: (title, body) => invoke('notify', { title, body }),
    setTrayStatus: (status, tooltip) => invoke('set_tray_status', { status, tooltip }),
    setAutostart: enabled => invoke('set_autostart', { enabled }),
    getAutostart: () => invoke('get_autostart'),
    showWindow: () => invoke('show_window'),
    log: message => invoke('app_log', { message }).catch(() => {}),
    takePendingPaths: () => invoke('take_pending_paths'),
    listen
  };
  if (typeof window !== 'undefined') window.ShunBridge = bridge;
})();
