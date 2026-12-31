; Removes a Companion Memory that came as an MSI before tauri.windows.conf.json set a publisher.
;
; Tauri's setup.exe looks for an installed MSI by the app's name and its publisher, and removes it first. It
; no longer finds one whose publisher was still "ci". Without this, the old app would stay beside the new one.

Var PreviousPublisherIndex
Var PreviousPublisherKey
Var PreviousPublisherValue
Var PreviousPublisherExitCode

!macro NSIS_HOOK_PREINSTALL
  ; As in Tauri's own search, a silent installation removes nothing.
  ${IfNot} ${Silent}
    StrCpy $PreviousPublisherIndex 0
    ${Do}
      EnumRegKey $PreviousPublisherKey HKLM "${WINDOWSUNINSTKEY}" $PreviousPublisherIndex
      IntOp $PreviousPublisherIndex $PreviousPublisherIndex + 1
      ${If} $PreviousPublisherKey != ""
        ReadRegStr $PreviousPublisherValue HKLM "${WINDOWSUNINSTKEY}\$PreviousPublisherKey" "DisplayName"
        ${If} $PreviousPublisherValue == "${PRODUCTNAME}"
          ReadRegStr $PreviousPublisherValue HKLM "${WINDOWSUNINSTKEY}\$PreviousPublisherKey" "Publisher"
          ${If} $PreviousPublisherValue == "ci"
            ; Only what Windows Installer put there is removed through msiexec.
            ReadRegDWORD $PreviousPublisherValue HKLM "${WINDOWSUNINSTKEY}\$PreviousPublisherKey" "WindowsInstaller"
            ${If} $PreviousPublisherValue = 1
              ${ExitDo}
            ${EndIf}
          ${EndIf}
        ${EndIf}
      ${EndIf}
    ${LoopUntil} $PreviousPublisherKey == ""

    ${If} $PreviousPublisherKey != ""
      MessageBox MB_OKCANCEL|MB_ICONINFORMATION "An older ${PRODUCTNAME} is installed on this PC. Setup removes it first. Your memories, sources and settings stay." IDOK +2
      Abort
      ClearErrors
      ExecWait '"$SYSDIR\msiexec.exe" /x $PreviousPublisherKey' $PreviousPublisherExitCode
      ${If} ${Errors}
        StrCpy $PreviousPublisherExitCode 2
      ${EndIf}
      ; 3010: removed, and Windows wants a restart.
      ${If} $PreviousPublisherExitCode <> 0
      ${AndIf} $PreviousPublisherExitCode <> 3010
        MessageBox MB_ICONEXCLAMATION "$(unableToUninstall)"
        Abort
      ${EndIf}
    ${EndIf}
  ${EndIf}
!macroend
