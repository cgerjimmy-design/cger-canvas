Unicode true
!include "MUI2.nsh"
!define MUI_ICON "Canvas.ico"
!define MUI_UNICON "Canvas.ico"
!define MUI_ABORTWARNING
!define APP "CGER 无限画布"
!define ARP "Software\Microsoft\Windows\CurrentVersion\Uninstall\CGERCanvas"
Name "${APP}"
OutFile "../../dist/release/CGER-Canvas-Windows-Setup.exe"
InstallDir "$LOCALAPPDATA\CGER-Canvas"
RequestExecutionLevel user
SetCompressor /SOLID lzma
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"

Section
  SetShellVarContext current
  SetOutPath "$INSTDIR"
  File "../../dist/release/CGER-Canvas.html"
  File "Canvas.ico"
  File /oname=LICENSE.txt "../../LICENSE"
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  CreateShortcut "$DESKTOP\${APP}.lnk" "$INSTDIR\CGER-Canvas.html" "" "$INSTDIR\Canvas.ico" 0
  CreateShortcut "$SMPROGRAMS\${APP}.lnk" "$INSTDIR\CGER-Canvas.html" "" "$INSTDIR\Canvas.ico" 0
  WriteRegStr HKCU "${ARP}" "DisplayName" "${APP}"
  WriteRegStr HKCU "${ARP}" "DisplayIcon" "$INSTDIR\Canvas.ico"
  WriteRegStr HKCU "${ARP}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${ARP}" "UninstallString" '$\"$INSTDIR\Uninstall.exe$\"'
  WriteRegDWORD HKCU "${ARP}" "NoModify" 1
  WriteRegDWORD HKCU "${ARP}" "NoRepair" 1
SectionEnd

Section "Uninstall"
  SetShellVarContext current
  Delete "$DESKTOP\${APP}.lnk"
  Delete "$SMPROGRAMS\${APP}.lnk"
  Delete "$INSTDIR\CGER-Canvas.html"
  Delete "$INSTDIR\Canvas.ico"
  Delete "$INSTDIR\LICENSE.txt"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
  DeleteRegKey HKCU "${ARP}"
SectionEnd
