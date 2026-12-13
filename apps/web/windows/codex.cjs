"use strict";
const fs=require("node:fs"), path=require("node:path"), os=require("node:os");
const {execFile}=require("node:child_process");
const execute=require("node:util").promisify(execFile);
const local=process.env.LOCALAPPDATA || path.join(os.homedir(),"AppData","Local");
const programs=process.env.ProgramFiles || "C:\\Program Files";
const ps=path.join(process.env.SystemRoot||"C:\\Windows","System32","WindowsPowerShell","v1.0","powershell.exe");
const opts={windowsHide:true,shell:false,encoding:"utf8"};
const probe={...opts,timeout:40000};
const storeId="9PLM9XGG6VKS";
const desktopId=/^OpenAI\.Codex_2p2nqsd0c76g0![\w.-]+$/i;
async function storeDesktop(){
    // Resolve the registered application ID. Do not execute a WindowsApps alias as a CLI.
    const command="Get-StartApps | Where-Object { $_.AppID -like 'OpenAI.Codex_2p2nqsd0c76g0!*' } | Select-Object -First 1 -ExpandProperty AppID";
    try {
        const {stdout}=await execute(ps,["-NoProfile","-NonInteractive","-Command",command],probe);
        if(desktopId.test(stdout.trim()))return stdout.trim();
    }catch{}
}
function dirs(base,pattern){
    try{
        return fs.readdirSync(base,{withFileTypes:true})
            .filter(e=>e.isDirectory() && pattern.test(e.name)).map(e=>path.join(base,e.name))
            .sort((a,b)=>fs.statSync(b).mtimeMs-fs.statSync(a).mtimeMs);
    }catch{return [];}
}
function candidates(){
    const home=os.homedir(),bin=path.join(local,"OpenAI","Codex","bin");
    const links=[path.join(local,"Microsoft","WinGet"),path.join(programs,"WinGet")];
    const fromPath=(process.env.PATH||"").split(";").filter(d=>/^[a-z]:[\\/]/i.test(d) &&
        !/\\WindowsApps(?:\\|$)/i.test(d) && !fs.existsSync(path.join(d,"resources","app.asar")));
    return [...new Set([
        ...dirs(bin,/^[a-f0-9]{8,64}$/i).map(d=>path.join(d,"codex.exe")),
        path.join(bin,"codex.exe"),
        path.join(local,"Programs","Codex","resources","codex-cli","bin","codex.exe"),
        path.join(local,"Programs","Codex","resources","codex.exe"),
        path.join(home,".codex","bin","codex.exe"),
        ...links.flatMap(base=>[path.join(base,"Links","codex.exe"),
            ...dirs(path.join(base,"Packages"),/^OpenAI\.Codex_Microsoft\.Winget\.Source_/i)
                .map(d=>path.join(d,"codex-"+(process.arch==="arm64"?"aarch64":"x86_64")+"-pc-windows-msvc.exe"))]),
        path.join(process.env.APPDATA||path.join(home,"AppData","Roaming"),"npm","node_modules","@openai","codex","bin","codex.js"),
        ...fromPath.map(d=>path.join(d,"codex.exe"))
    ])].filter(f=>{try{return fs.statSync(f).isFile();}catch{return false;}});
}
async function cli(env){
    for(const file of candidates()){
        const js=file.endsWith(".js");
        try{
            const {stdout}=await execute(js?process.execPath:file,js?[file,"--version"]:["--version"],{...probe,env});
            if(/^codex(?:-cli)?\s+\d+\./i.test(stdout.trim()))return file;
        }catch{}
    }
}
async function findNode(bundled){
    for(const f of [bundled,path.join(programs,"nodejs","node.exe"),path.join(local,"Programs","nodejs","node.exe")]){
        try{
            const {stdout}=await execute(f,["--version"],probe);
            if(Number(/^v(\d+)\./.exec(stdout.trim())?.[1])>=22)return f;
        }catch{}
    }
}
// All executable names, package IDs and sources are fixed here, never supplied by a page.
const packages={
    desktop:{label:"Codex 官方桌面版",id:storeId,source:"msstore"},
    cli:{label:"OpenAI Codex CLI",id:"OpenAI.Codex",source:"winget"},
    node:{label:"Node.js LTS",id:"OpenJS.NodeJS.LTS",source:"winget"}
};
let installing=false;
async function install(key,confirm,shell){
    if(!Object.hasOwn(packages,key)||installing)throw Error("请等待当前安装完成。");
    installing=true;
    try{
        const {label,id,source}=packages[key];
        await confirm("安装 "+label+"？","将使用 Windows 程序包管理器安装 "+id+"。如需确认许可，请在系统窗口查看。完成后自动检测，不会购买订阅或发送模型任务。");
        const script="$ErrorActionPreference='Stop';$cmd=Join-Path $env:LOCALAPPDATA 'Microsoft\\WindowsApps\\winget.exe';"+
            "if(!(Test-Path -LiteralPath $cmd)){exit 81};"+
            "$p=Start-Process -FilePath $cmd -ArgumentList 'install --id "+id+" --exact --source "+source+" --no-upgrade' -Wait -PassThru;exit $p.ExitCode";
        try{await execute(ps,["-NoProfile","-NonInteractive","-Command",script],opts);}
        catch(e){
            if(e.code===81){
                const page=key==="desktop"?storeId:"9NBLGGH4NNS1";
                await shell.openExternal("https://apps.microsoft.com/detail/"+page);
                throw Error(key==="desktop"?"已打开微软商店。安装 Codex 后重新检测。":"未检测到 WinGet。请在已打开的微软商店更新「应用安装程序」，然后重试。");
            }
            throw Error("系统安装未完成，请检查系统确认窗口、商店连接或软件安装权限，然后重试。");
        }
    }finally{installing=false;}
}
module.exports={storeDesktop,cli,findNode,install};
