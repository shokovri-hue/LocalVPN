!macro customInstall
  ; Один раз при установке создаём задачу-помощника с правами администратора:
  ; Windows спросит разрешение один раз, дальше VPN включается и выключается без UAC.
  ExecShell "runas" "$INSTDIR\LocalVPN.exe" "--helper-setup"
!macroend

!macro customUnInstall
  ; Убираем задачу помощника при удалении приложения
  nsExec::ExecToLog 'schtasks.exe /End /TN "LocalVPNHelper"'
  nsExec::ExecToLog 'schtasks.exe /Delete /TN "LocalVPNHelper" /F'
!macroend
