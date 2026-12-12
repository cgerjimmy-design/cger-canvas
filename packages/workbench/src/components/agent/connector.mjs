// Shared between the offline download button and the GitHub release.
export const clients = ["codex", "claude", "antigravity", "doubao", "deepseek"];
export function installer(client, isWin, code) {
    if (!clients.includes(client)) throw Error("Unknown client");
    const loader =
        "const fs=require('fs'),p=require('path'),root=p.join(require('os').homedir(),'.cger-canvas'),file=p.join(root,'cger-canvas-mcp.cjs');if(Number(process.versions.node.split('.')[0])<22)throw Error('Node.js 22+ required');fs.mkdirSync(root,{recursive:true,mode:448});if(!fs.lstatSync(root).isDirectory())throw Error('Invalid directory');const src=fs.readFileSync(process.argv[1],'utf8').split('// CGER_'+'CONNECTOR_START')[1];if(!src)throw Error('Invalid package');const tmp=file+'.'+process.pid+'.tmp';fs.writeFileSync(tmp,src,{flag:'wx',mode:384});fs.renameSync(tmp,file);require('child_process').execFileSync(process.execPath,[file,'--install','" +
        client +
        "'],{stdio:'inherit'});console.log(p.join(require('os').homedir(),'CGER-Canvas-MCP'));";
    const prefix = isWin
        ? '@echo off\r\nchcp 65001 >nul\r\nwhere node >nul 2>nul || (echo Install Node.js 22+ first. & pause & exit /b 1)\r\nnode -e "' +
          loader +
          '" "%~f0"\r\npause\r\nexit /b\r\n'
        : '#!/bin/sh\nexport PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"\nnode -e "' + loader + '" "$0"\nexit $?\n';
    return prefix + "// CGER_CONNECTOR_START\n" + code;
}
