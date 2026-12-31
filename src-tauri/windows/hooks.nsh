; Clean up Skill Atlas's managed CLI launchers and user PATH entry on a real uninstall,
; never during an in-place auto-update (`$UpdateMode = 1`).
!macro NSIS_HOOK_PREUNINSTALL
  ${If} $UpdateMode <> 1
    ${If} ${FileExists} "$INSTDIR\${MAINBINARYNAME}.exe"
      ExecWait '"$INSTDIR\${MAINBINARYNAME}.exe" --uninstall-cleanup'
    ${EndIf}
    RMDir "$INSTDIR\bin"
  ${EndIf}
!macroend
