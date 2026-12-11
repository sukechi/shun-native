; Shun Transfer NSIS hooks (Tauri bundle.windows.nsis.installerHooks).
;
; Clean-uninstall policy:
; - Always remove the login autostart registration on a real uninstall.
; - Ask whether to delete this app's own data (settings/pairing in
;   %APPDATA%\jp.sukechi.shuntransfer and logs/cache in
;   %LOCALAPPDATA%\jp.sukechi.shuntransfer). Default is Yes so the PC
;   returns to a clean state; silent uninstalls also default to Yes.
; - Never touch the user-chosen save folder or received files in it.
; - Do nothing extra during an update ($UpdateMode = 1): an update runs
;   the old uninstaller first and must keep settings, pairing and
;   autostart exactly as they were.

!macro SHUN_REMOVE_AUTOSTART
  ; tauri-plugin-autostart writes a Run value named after the app. Delete
  ; every name this app may have used, in both hives (the underlying
  ; auto-launch crate can land in HKLM when the app ran elevated).
  ; DeleteRegValue is harmless when the value or permission is absent.
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${PRODUCTNAME}"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${MAINBINARYNAME}"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${BUNDLEID}"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "shun-transfer"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "シュン転送"
  DeleteRegValue HKLM "Software\Microsoft\Windows\CurrentVersion\Run" "${PRODUCTNAME}"
  DeleteRegValue HKLM "Software\Microsoft\Windows\CurrentVersion\Run" "${MAINBINARYNAME}"
  DeleteRegValue HKLM "Software\Microsoft\Windows\CurrentVersion\Run" "${BUNDLEID}"
  DeleteRegValue HKLM "Software\Microsoft\Windows\CurrentVersion\Run" "shun-transfer"
  DeleteRegValue HKLM "Software\Microsoft\Windows\CurrentVersion\Run" "シュン転送"
  ; Task Manager's enabled/disabled bookkeeping for the same entries.
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "${PRODUCTNAME}"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "${MAINBINARYNAME}"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "${BUNDLEID}"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "shun-transfer"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "シュン転送"
  ; The autostart plugin uses the registry, not a Startup shortcut, but
  ; remove a same-named shortcut if one ever exists.
  Delete "$SMSTARTUP\${PRODUCTNAME}.lnk"
  Delete "$SMSTARTUP\shun-transfer.lnk"
  Delete "$SMSTARTUP\シュン転送.lnk"
  ; Toast-notification identity, if Windows registered one for this app.
  DeleteRegKey HKCU "Software\Classes\AppUserModelId\${BUNDLEID}"
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  ; The app is tray-resident: closing its window only hides it, so stop
  ; the process or the executable stays locked during file removal.
  ExecWait '"$SYSDIR\taskkill.exe" /F /IM "${MAINBINARYNAME}.exe"' $0
  Sleep 500
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  ${If} $UpdateMode <> 1
    !insertmacro SHUN_REMOVE_AUTOSTART
    MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON1 "シュン転送の設定データ（保存先の設定・ペアリング情報・記録）も削除しますか？$\r$\n$\r$\n「はい」: このPCをきれいな状態に戻します（おすすめ）$\r$\n「いいえ」: 設定を残します。再インストールすると設定が復活します$\r$\n$\r$\n※ 保存フォルダに受け取ったファイルは、どちらを選んでも消えません。" /SD IDYES IDYES shun_delete_data IDNO shun_keep_data
    shun_delete_data:
      RMDir /r "$APPDATA\${BUNDLEID}"
      RMDir /r "$LOCALAPPDATA\${BUNDLEID}"
      Goto shun_uninstall_done
    shun_keep_data:
      DetailPrint "設定データは残しました: $APPDATA\${BUNDLEID}"
    shun_uninstall_done:
  ${EndIf}
!macroend
