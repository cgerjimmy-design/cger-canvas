// Shared between the offline download button and the GitHub release.
export const clients = ["codex", "claude", "antigravity", "minimax", "doubao", "deepseek"];
export function installer(client, isWin, code) {
    if (!clients.includes(client)) throw Error("Unknown client");
    const loader =
        "const fs=require('fs'),p=require('path'),root=p.join(require('os').homedir(),'.cger-canvas'),file=p.join(root,'cger-canvas-mcp.cjs');if(Number(process.versions.node.split('.')[0])<22)throw Error('Node.js 22+ required');fs.mkdirSync(root,{recursive:true,mode:448});if(!fs.lstatSync(root).isDirectory())throw Error('Invalid directory');const src=fs.readFileSync(process.argv[1],'utf8').split('// CGER_'+'CONNECTOR_START')[1];if(!src)throw Error('Invalid package');const tmp=file+'.'+process.pid+'.tmp';fs.writeFileSync(tmp,src,{flag:'wx',mode:384});fs.renameSync(tmp,file);require('child_process').execFileSync(process.execPath,[file,'--install','" +
        client +
        "'],{stdio:'inherit'});console.log(p.join(require('os').homedir(),'CGER-Canvas-MCP'));";
    const prefix = isWin
        ? [
            "@echo off", "chcp 65001 >nul", "setlocal DisableDelayedExpansion",
            'set "CGER_NODE=node.exe"',
            'node.exe -e "process.exit(parseInt(process.versions.node)>=22?0:1)" >nul 2>nul',
            'if not errorlevel 1 goto cger_ready',
            'choice /C YN /M "需要 Node.js 22+。是否使用 WinGet 安装官方 Node.js LTS？"',
            'if not "%errorlevel%"=="1" exit /b 1',
            'if not exist "%LOCALAPPDATA%\\Microsoft\\WindowsApps\\winget.exe" goto cger_missing',
            '"%LOCALAPPDATA%\\Microsoft\\WindowsApps\\winget.exe" install --exact --id OpenJS.NodeJS.LTS --source winget',
            'set "CGER_NODE=%ProgramFiles%\\nodejs\\node.exe"',
            'if exist "%CGER_NODE%" goto cger_ready',
            ':cger_missing','echo 请从 https://nodejs.org/ 安装 Node.js LTS，完成后重新运行本文件。','pause','exit /b 1',
            ':cger_ready', '"%CGER_NODE%" -e "'
          ].join("\r\n") +
          loader +
          '" "%~f0"\r\npause\r\nexit /b\r\n'
        : '#!/bin/sh\nexport PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"\nnode -e "' + loader + '" "$0"\nexit $?\n';
    return prefix + "// CGER_CONNECTOR_START\n" + code;
}
