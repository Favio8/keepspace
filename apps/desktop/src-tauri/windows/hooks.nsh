; Preserve the previous sign-in preference during migration, /UPDATE,
; and interactive "Uninstall before installing" upgrades.
!define KEEPSPACE_RUN "Software\Microsoft\Windows\CurrentVersion\Run"

Var KeepSpaceAutoStartSnapshot

!macro KEEPSPACE_CAPTURE_AUTOSTART
  Push $0
  ${If} $KeepSpaceAutoStartSnapshot != "1"
    ReadRegStr $0 HKCU "${KEEPSPACE_RUN}" "KeepSpace"
    ${If} $0 != ""
    ${OrIf} ${FileExists} "$SMSTARTUP\KeepSpace.lnk"
      StrCpy $KeepSpaceAutoStartSnapshot "1"
    ${EndIf}
  ${EndIf}
  Pop $0
!macroend

!ifdef MUI_INCLUDED
  !ifndef MUI_CUSTOMFUNCTION_GUIINIT
    !define MUI_CUSTOMFUNCTION_GUIINIT KeepSpaceGuiInit
    Function KeepSpaceGuiInit
      ; Snapshot before PageReinstall can run the previous uninstaller.
      !insertmacro KEEPSPACE_CAPTURE_AUTOSTART
    FunctionEnd
  !endif
!endif

!macro NSIS_HOOK_PREINSTALL
  ; Also snapshot for silent/passive installs where .onGUIInit does not run.
  !insertmacro KEEPSPACE_CAPTURE_AUTOSTART
!macroend

!macro NSIS_HOOK_POSTINSTALL
  Push $0
  ReadRegStr $0 HKCU "${KEEPSPACE_RUN}" "KeepSpace"
  ${If} $KeepSpaceAutoStartSnapshot == "1"
  ${OrIf} $0 != ""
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
