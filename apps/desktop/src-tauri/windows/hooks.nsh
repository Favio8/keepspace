; Preserve the previous sign-in preference during migration and /UPDATE.
!define KEEPSPACE_RUN "Software\Microsoft\Windows\CurrentVersion\Run"

!macro NSIS_HOOK_POSTINSTALL
  Push $0
  ReadRegStr $0 HKCU "${KEEPSPACE_RUN}" "KeepSpace"
  ${If} $0 != ""
  ${OrIf} ${FileExists} "$SMSTARTUP\KeepSpace.lnk"
    ClearErrors
    WriteRegStr HKCU "${KEEPSPACE_RUN}" "KeepSpace" '"$INSTDIR\${MAINBINARYNAME}.exe" --background'
    ${IfNot} ${Errors}
      Delete "$SMSTARTUP\KeepSpace.lnk"
    ${EndIf}
  ${EndIf}
  Pop $0
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  ; Tauri removes the HKCU Run value on a regular uninstall.
  ${If} $UpdateMode <> 1
    Delete "$SMSTARTUP\KeepSpace.lnk"
  ${EndIf}
!macroend
