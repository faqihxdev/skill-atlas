; Clean up Skill Atlas's managed CLI launchers and user PATH entry on a real uninstall,
; never during an in-place auto-update (`$UpdateMode = 1`).
!macro NSIS_HOOK_PREUNINSTALL
  ${If} $UpdateMode <> 1
    !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"
    ${If} ${FileExists} "$INSTDIR\${MAINBINARYNAME}.exe"
      ExecWait '"$INSTDIR\${MAINBINARYNAME}.exe" --uninstall-cleanup' $0
      ${If} $0 <> 0
        DetailPrint "Skill Atlas CLI cleanup skipped (exit $0)"
      ${EndIf}
    ${EndIf}
  ${EndIf}
!macroend
