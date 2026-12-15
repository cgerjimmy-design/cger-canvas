"use strict";
const { app, BrowserWindow, ipcMain, dialog, shell, session, powerMonitor } = require("electron");
const { spawn } = require("node:child_process");
const os = require("node:os");
const path = require("node:path"), fs=require("node:fs");
const { pathToFileURL }=require("node:url");
const bucket=require("./bucket.cjs").createBucket();
const {createFiles}=require("./files.cjs");
const page=path.join(__dirname, "canvas.html");
const codex=require("./codex.cjs");
const bundled=path.join(__dirname,"runtime","win32-x64","node.exe");
let node=bundled;
const execute=require("node:util").promisify(require("node:child_process").execFile);
const options={windowsHide:true,shell:false,encoding:"utf8"};
const helper=path.join(__dirname,"cger-canvas-mcp.cjs");
const worker=path.join(__dirname,"subscriptions.cjs");
const systemRoot=process.env.SystemRoot||process.env.WINDIR||"C:\\Windows";
const ps=path.join(systemRoot,"System32","WindowsPowerShell","v1.0","powershell.exe");
const providers={codex:"ChatGPT · Codex",antigravity:"Antigravity",minimax:"MiniMax Token Plan",doubao:"豆包接单对话"};
const clients={doubao:["Doubao","豆包"],minimax:["MiniMax Code","MiniMax"],codex:["Codex"],antigravity:["Antigravity"],claude:["Claude"],deepseek:["DeepSeek Harness","DeepSeek"]};
const jobs=new Map();
let files,win;
let receipt, preparing;
const updateArgs = op => [path.join(__dirname,"updates.cjs"),op,path.join(app.getPath("userData"),"updates"),
    path.resolve(__dirname,"../../.."),app.getVersion()];
async function prepareUpdate() {
    if (!preparing) {
        preparing=execute(bundled,updateArgs("prepare"),options).then(({stdout})=>{
            const info=JSON.parse(stdout);
            receipt=stdout;
            return {next:info.next,failed:info.failed};
        }).finally(()=>{preparing=undefined;});
    }
    return preparing;
}
app.once("will-quit",()=>{
    if(!receipt)return;
    // A process running the installed node.exe would keep the old directory locked.
    try {
        const args=updateArgs("install"), cache=args[2];
        const nodeCopy=path.join(cache,"update-node.exe");
        fs.copyFileSync(bundled,nodeCopy);
        const child=spawn(nodeCopy,[...args,receipt,String(process.pid)],{
            detached:true,windowsHide:true,stdio:"ignore",cwd:cache,shell:false,
        });
        child.on("error",()=>fs.writeFileSync(path.join(cache,"failed"),"1"));
        child.unref();
    } catch { /* The original application is still installed. */ }
});
function application(id) {
    if (!Object.hasOwn(clients,id)) return;
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    const programFiles = process.env.ProgramFiles || "C:\\Program Files";
    const programFilesX86 = process.env["ProgramFiles(x86)"];
    const roots = [path.join(localAppData, "Programs"), localAppData, programFiles, programFilesX86].filter(Boolean);
    for (const root of roots) {
        for (const name of clients[id]) {
            const exe=path.join(root,name,name+".exe");
            if (fs.existsSync(exe)) return exe;
        }
    }
}
function assert(ok,message="请核对当前画布和官方客户端。") {
    if (!ok) throw Error(message);
}
function killProcessTree(proc) {
    if (!proc || proc.exitCode !== null) return;
    if (process.platform === "win32" && proc.pid) {
        try {
            const killer = spawn(path.join(systemRoot, "System32", "taskkill.exe"), ["/PID", String(proc.pid), "/T", "/F"], {
                windowsHide: true,
                shell: false,
                stdio: "ignore",
            });
            killer.on("error", () => {
                try { proc.kill(); } catch {}
            });
            killer.unref();
            return;
        } catch {
            /* fallback to direct kill */
        }
    }
    try { proc.kill(); } catch {}
}
function stop(id, force = false) {
    const job=jobs.get(id);
    if (job && job.exitCode === null) {
        if (force || job.voice || !job.stdin || !job.stdin.writable) {
            killProcessTree(job);
        } else {
            try { job.stdin.end("stop\n"); } catch {}
            const timer = setTimeout(() => killProcessTree(job), 1200);
            timer.unref();
        }
    }
    return true;
}
function run(id,program,args,input,interactive=false) {
    assert(!jobs.has(id));
    return new Promise((resolve,reject)=>{
        const p=spawn(program,args,{cwd:__dirname,windowsHide:true,shell:false,stdio:["pipe","pipe","ignore"]});
        jobs.set(id,p);
        p.voice=interactive;
        let result="";
        p.stdout.setEncoding("utf8").on("data",data=>result+=data);
        p.stdin.on("error",()=>{});
        p.on("error",()=>reject(Error("无法启动本地组件，请检查安装。")));
        p.once("close",code=>{
            jobs.delete(id);
            if(code===0)resolve(result);
            else reject(Error(interactive?"请检查中文语音包、麦克风权限和输入设备。可按 Win + H 听写。":"操作已停止或客户端没有完成任务。"));
        });
        if (interactive || args[0]===worker) p.stdin.write(JSON.stringify(input)+"\n");
        else p.stdin.end(input ? JSON.stringify(input) : "");
    });
}
async function confirm(title,message) {
    const answer=await dialog.showMessageBox(win,{type:"question",buttons:["继续","取消"],cancelId:1,defaultId:1,title:"CGER 无限画布",message:title,detail:message});
    assert(answer.response===0,"已取消，未发送任务。");
}
async function runtime(){
    const found=await codex.findNode(bundled);
    if(found)return node=found;
    await codex.install("node",confirm,shell);
    const installed=await codex.findNode(bundled);
    assert(installed,"仍未检测到 Node.js 22 以上版本，请重新打开画布后再试。");
    return node=installed;
}
async function codexDesktop(){
    return application("codex") || await codex.storeDesktop();
}
async function addClient(client){
    const program=await runtime();
    assert(fs.existsSync(helper),"连接器文件缺失。请重新安装完整的 Windows 画布。");
    try{
        const {stdout}=await execute(program,[helper,"--install",client],options);
        assert(stdout.trim());
        return stdout.trim();
    }catch(e){
        const error=e.stderr||"";
        if(error.includes("同名连接"))throw Error("已有同名 cger_canvas 配置，未覆盖。请先在客户端检查该连接的路径和启用状态。");
        if(error.includes("CODEX_HOME"))throw Error("CODEX_HOME 必须指向本机配置目录的绝对路径。未写入。");
        if(error.includes("正在修改"))throw Error("配置正在被其他程序修改，请稍后重试。");
        throw Error("安装未完成。请检查客户端配置目录是否可写，以及系统是否允许启动画布内置的 Node.js。");
    }
}
async function subscriptions(r) {
    if(r.op==="prepareUpdate")return prepareUpdate();
    const {op,provider,id,project}=r;
    if(op==="desktops"){
        const names=Object.keys(clients).filter(application);
        if(!names.includes("codex") && await codex.storeDesktop())names.push("codex");
        return names;
    }
    if(op==="repairCodex" && provider==="codex"){
        await runtime();
        const check=async()=>JSON.parse(await run("diagnose-codex",node,[worker],{op:"probe",provider:"codex"}));
        if((await check()).found)return true;
        await codex.install("cli",confirm,shell);
        assert((await check()).found,"仍无法启动 Codex CLI，请检查 Windows 应用控制权限后重试。");
        return true;
    }
    if(op==="open"){
        const exe=application(provider);
        if(!exe && provider==="codex"){
            const id=await codex.storeDesktop();
            if(!id)return false;
            spawn(path.join(systemRoot,"explorer.exe"),["shell:AppsFolder\\"+id],{windowsHide:true,shell:false,stdio:"ignore"}).on("error",()=>{});
            return true;
        }
        return !!exe && !(await shell.openPath(exe));
    }
    if(op.startsWith("folder"))return files.folder(r);
    assert(/^[a-f0-9-]{36}$/i.test(id));
    if(op==="cancel")return stop(id);
    assert(["catalog","run"].includes(op) && Object.hasOwn(providers,provider) && typeof project==="string" && project);
    const request={op,provider,model:r.model,text:r.text,kind:r.kind,effort:r.effort,images:r.images};
    if(op==="run"){
        assert(["text","image"].includes(r.kind)&&/^[\w.:-]+$/.test(r.model)&&typeof r.text==="string"&&r.text.trim());
        if(provider==="codex")request.cwd=files.root(project);
        await confirm("使用 "+providers[provider]+" 执行任务？", r.model+" · "+r.text.length+" 个字符 · "+(r.images?.length||0)+" 张图\n使用官方账号额度，不调用 CGER。\n\n"+r.text.slice(0,260));
    }
    if(!fs.existsSync(node)){
        node=await codex.findNode(bundled)||bundled;
        assert(fs.existsSync(node),"未找到画布内置 Node.js，请检测并修复。");
    }
    const result=JSON.parse(await run(id,node,[worker],request));
    assert(!result.error,result.error);
    return result;
}
async function link(r) {
    if(r.op==="parameters" && ["deepseek","doubao"].includes(r.client))return {command:node,args:[helper]};
    if(r.op==="install"){
        assert(Object.hasOwn(clients,r.client));
        await confirm("连接 "+clients[r.client][0]+"？","只添加画布 MCP。修改现有客户端配置前会先备份。");
        return addClient(r.client);
    }
    if(r.op==="checkCodex")return !!(await codexDesktop());
    if(r.op==="installDesktop"){
        if(!await codexDesktop())await codex.install("desktop",confirm,shell);
        assert(await codexDesktop(),"安装后未检测到 Codex，请启动官方桌面版后重新检测。");
        return true;
    }
    if(r.op==="verifyLink"){
        try{
            const {stdout}=await execute(node,[helper,"--verify-link"],options);
            return stdout.includes("本机画布自检通过");
        }catch{return false;}
    }
    return files.link(r);
}
async function voice(r) {
    assert(/^[a-f0-9-]{36}$/i.test(r.id));
    if(r.op==="stop"||r.op==="finish")return stop(r.id);
    assert(r.op==="listen"||r.op==="speak");
    return (await run(r.id,ps,["-NoProfile","-NonInteractive","-File",path.join(__dirname,"speech.ps1")],r,true)).trim();
}
function expose(channel,handler) {
    ipcMain.handle(channel,async(event,r)=>{
        if(event.sender!==win.webContents || event.senderFrame!==win.webContents.mainFrame || event.senderFrame.url.split("#")[0]!==pathToFileURL(page).href)
            return {error:"拒绝访问"};
        try { return {value:await handler(r)}; }
        catch(e){return {error:e.code || !(e instanceof Error) ? "无法访问，请检查目录或重新连接。" : e.message};}
    });
}
function external(url) {
    try { if(new URL(url).protocol==="https:") void shell.openExternal(url); } catch {}
}
if(!app.requestSingleInstanceLock())app.quit();
else {
    app.on("second-instance",()=>{if(win){win.restore();win.focus();}});
    app.whenReady().then(()=>{
        win=new BrowserWindow({title:"CGER 无限画布",width:1450,height:930,autoHideMenuBar:true,icon:path.join(__dirname,"Canvas.ico"),
            webPreferences:{preload:path.join(__dirname,"preload.cjs"),contextIsolation:true,nodeIntegration:false,sandbox:true,webviewTag:false,backgroundThrottling:false}});
        const notifyRendererWake=()=>{
            if(!win||win.isDestroyed()||win.webContents.isDestroyed())return;
            win.webContents.executeJavaScript('window.dispatchEvent(new Event("canvas:system-resume"))').catch(()=>{});
        };
        win.on("restore",notifyRendererWake);
        if(powerMonitor&&typeof powerMonitor.on==="function"){
            powerMonitor.on("resume",notifyRendererWake);
            powerMonitor.on("unlock-screen",notifyRendererWake);
        }
        files=createFiles(app.getPath("userData"),async()=>{
            for (;;) {
                const result=await dialog.showOpenDialog(win,{title:"选择画布项目文件夹（建议避开 C 盘）",properties:["openDirectory","createDirectory"]});
                if (result.canceled || !result.filePaths.length) return;
                const folder=result.filePaths[0];
                if (!/^c:[\\/]/i.test(folder)) return folder;
                const answer=await dialog.showMessageBox(win,{
                    type:"warning",title:"项目在 C 盘",message:"视频可能占满系统盘，建议改选 D 盘或其他数据盘。",
                    buttons:["重新选择","仍用 C 盘","取消"],defaultId:0,cancelId:2
                });
                if (answer.response===1) return folder;
                if (answer.response!==0) return;
            }
        },async dir=>!(await shell.openPath(dir)));
        session.defaultSession.setPermissionRequestHandler((_wc,permission,callback)=>callback(permission==="clipboard-sanitized-write"));
        win.webContents.setWindowOpenHandler(({url})=>{external(url);return {action:"deny"};});
        win.webContents.on("will-navigate",(e,url)=>{e.preventDefault();external(url);});
        win.webContents.on("will-attach-webview",event=>event.preventDefault());
        win.on("closed",()=>{for(const id of jobs.keys())stop(id,true);files.dispose();bucket.dispose();app.quit();});
        expose("canvas-bucket",bucket.handle);
        expose("subscriptions",subscriptions);
        expose("canvas-link",link);
        expose("voice",voice);
        win.loadFile(page);
    });
}
