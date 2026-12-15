Unicode true
!include "MUI2.nsh"
!include "FileFunc.nsh"
!define MUI_ICON "Canvas.ico"
!define MUI_UNICON "Canvas.ico"
!define MUI_ABORTWARNING
!define APP "CGER 无限画布"
!define ARP "Software\Microsoft\Windows\CurrentVersion\Uninstall\CGERCanvas"
Name "${APP}"
OutFile "..\..\dist\release\CGER-Canvas-Windows-Setup.exe"
InstallDir "$LOCALAPPDATA\CGER-Canvas"
RequestExecutionLevel user
SetCompressor /SOLID lzma
SetCompressorDictSize 64
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"

Section
  SetShellVarContext current
  ${GetParameters} $R0
  ClearErrors
  ${GetOptions} $R0 "/STAGE" $R1
  IfErrors 0 stage_ready
  IfFileExists "$INSTDIR\desktop\CGER-Canvas.exe" 0 stage_ready
    nsExec::ExecToLog '"$SYSDIR\taskkill.exe" /IM CGER-Canvas.exe /T /F'
    Pop $R2
    Sleep 300
  stage_ready:
  SetOutPath "$INSTDIR"
  File "..\..\dist\release\CGER-Canvas.html"
  File "Canvas.ico"
  File /oname=LICENSE.txt "..\..\LICENSE"
  SetOutPath "$INSTDIR\desktop"
  File /r "..\..\dist\native-win\*"
  SetOutPath "$INSTDIR"
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  ${GetParameters} $R0
  ClearErrors
  ${GetOptions} $R0 "/STAGE" $R1
  IfErrors normal_install
  Return
  normal_install:
  CreateDirectory "$DESKTOP"
  CreateDirectory "$SMPROGRAMS"
  SetOutPath "$INSTDIR\desktop"
  ClearErrors
  CreateShortcut "$DESKTOP\${APP}.lnk" "$INSTDIR\desktop\CGER-Canvas.exe" "" "$INSTDIR\Canvas.ico" 0
  IfErrors 0 desktop_ok
    MessageBox MB_ICONEXCLAMATION|MB_OK "无法更新桌面快捷方式，请从开始菜单打开 ${APP}，或直接运行 $INSTDIR\desktop\CGER-Canvas.exe。" /SD IDOK
  desktop_ok:
  ClearErrors
  CreateShortcut "$SMPROGRAMS\${APP}.lnk" "$INSTDIR\desktop\CGER-Canvas.exe" "" "$INSTDIR\Canvas.ico" 0
  IfErrors 0 menu_ok
    MessageBox MB_ICONEXCLAMATION|MB_OK "无法更新开始菜单，请直接运行 $INSTDIR\desktop\CGER-Canvas.exe。" /SD IDOK
  menu_ok:
  SetOutPath "$INSTDIR"
  CreateShortcut "$SMPROGRAMS\CGER 网页版（原画布数据）.lnk" "$INSTDIR\CGER-Canvas.html" "" "$INSTDIR\Canvas.ico" 0
  WriteRegStr HKCU "${ARP}" "DisplayName" "${APP}"
  WriteRegStr HKCU "${ARP}" "DisplayIcon" "$INSTDIR\Canvas.ico"
  WriteRegStr HKCU "${ARP}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${ARP}" "UninstallString" '$\"$INSTDIR\Uninstall.exe$\"'
  WriteRegDWORD HKCU "${ARP}" "NoModify" 1
  WriteRegDWORD HKCU "${ARP}" "NoRepair" 1
SectionEnd

Section "Uninstall"
  SetShellVarContext current
  IfFileExists "$INSTDIR\desktop\CGER-Canvas.exe" 0 uninstall_files
    nsExec::ExecToLog '"$SYSDIR\taskkill.exe" /IM CGER-Canvas.exe /T /F'
    Pop $R2
    Sleep 300
  uninstall_files:
  Delete "$DESKTOP\${APP}.lnk"
  Delete "$SMPROGRAMS\${APP}.lnk"
  Delete "$SMPROGRAMS\CGER 网页版（原画布数据）.lnk"
  RMDir /r "$INSTDIR\desktop"
  Delete "$INSTDIR\CGER-Canvas.html"
  Delete "$INSTDIR\Canvas.ico"
  Delete "$INSTDIR\LICENSE.txt"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
  DeleteRegKey HKCU "${ARP}"
SectionEnd
