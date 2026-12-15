// Only for packaging. A customer does not run an installer for Node or mcode.
import { dirname, join, resolve } from "node:path";
import { existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync, chmodSync, renameSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import {createHash} from "node:crypto";
const cache = resolve(process.env.CGER_RUNTIME_DIR || "dist/runtime");
const command=(file,args,opts={})=>execFileSync(file,args,{stdio:"inherit", windowsHide:true, ...opts});
const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
function renameSyncWithRetry(from, to) {
    const delays = [15, 30, 60, 100, 140, 160];
    for (let i = 0; ; i++) {
        try { renameSync(from, to); return; }
        catch (err) {
            if (!["EPERM", "EACCES", "EBUSY"].includes(err?.code) || i >= delays.length) throw err;
            try { Atomics.wait(sleepBuf, 0, 0, delays[i]); } catch { /* ignore */ }
        }
    }
}
const sha=(file,algorithm="sha256",encoding="hex")=>createHash(algorithm).update(readFileSync(file)).digest(encoding);
mkdirSync(cache,{recursive:true});
function fetchAsset(url,hash,algorithm="sha256",encoding="hex") {
    const dest=join(cache,url.split("/").pop());
    if (!existsSync(dest)) {
        const tmp=dest+".part";
        const curlExe=process.platform==="win32"?join(process.env.SystemRoot||process.env.WINDIR||"C:\\Windows","System32","curl.exe"):"curl";
        command(curlExe,["-fLsS","--proto","=https","--proto-redir","=https","--retry","3","-o",tmp,url]);
        if (sha(tmp,algorithm,encoding)!==hash) throw Error("Download verification failed "+url);
        renameSyncWithRetry(tmp,dest);
    }
    if (sha(dest,algorithm,encoding)!==hash) throw Error("Corrupt download "+dest);
    return dest;
}
function expand(archive,dir) {
    mkdirSync(dir,{recursive:true});
    const sysRoot=process.env.SystemRoot||process.env.WINDIR||"C:\\Windows";
    command(process.platform==="win32"?join(sysRoot,"System32","tar.exe"):"tar",["-xf",archive,"-C",dir]);
}
const files={
 "darwin-arm64":["a729e07b7a04780eaf657544ab0a6d6c25a64a06f835cbc4caf50d9fe4126e14","6eaefc8a9c088fea873365f7db2c0f89be6ea021ede62f6a71832f5130826a93"],
 "darwin-x64":["584e8ea7a28ae61bd74d550c23883026b6febf7c0def35588a0ff62128875272","f9fe570a2ef7d6069196dd595f49bc8592574963dd1f249dcaa8878626773fc9"],
 "win32-x64":["97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc","4ee5e653174d6ddd301605d351798cdae2613da06c4f37ecdce263021fcf1255"]
};
const win=process.argv[2]==="win";
if(win)expand(fetchAsset("https://github.com/electron/electron/releases/download/v45.7.0/electron-v45.7.0-win32-x64.zip","911cf1d9f6f0af55971f53a3e316b5c22706eaba6c54095f976446932c3cfd82"),join(cache,"electron"));
const cli=fetchAsset("https://registry.npmjs.org/@minimax-ai/code/-/code-0.8.8.tgz","S6AI8FhqqpqEVqmvBzNmJHWh8Vo2CatWR+egqkSX9sJnEA6UhrpFaqb40OqDPryWu6jqtjO1TLRxMeVmNDCFjw==","sha512","base64");
for(const platform of win?["win32-x64"]:["darwin-arm64","darwin-x64"]) {
    const [os,cpu]=platform.split("-");
    const dir=join(cache,platform);
    const name="node-v24.24.0-"+(win?"win-x64":platform);
    const [nodeHash,sqliteHash]=files[platform];
    expand(fetchAsset("https://nodejs.org/dist/v24.24.0/"+name+(win?".zip":".tar.gz"),nodeHash),cache);
    mkdirSync(dir,{recursive:true});
    const exe=win?"node.exe":"node";
    copyFileSync(join(cache,name,win?"":"bin",exe),join(dir,exe));
    if(!win)chmodSync(join(dir,exe),0o755);
    copyFileSync(join(cache,name,"LICENSE"),join(dir,win?"NODE-LICENSE.txt":"LICENSE"));
    writeFileSync(join(dir,"package.json"),'{"private":true}');
    const npmArgs=["install","--no-fund","--no-audit","--ignore-scripts","--no-package-lock","--no-save","--include=optional","--os="+os,"--cpu="+cpu,"--registry=https://registry.npmjs.org",cli];
    if(process.platform==="win32"){
        const nodeDir=dirname(process.execPath);
        const npmCli=[join(nodeDir,"node_modules","npm","bin","npm-cli.js"),join(nodeDir,"..","node_modules","npm","bin","npm-cli.js")].find(existsSync);
        if(npmCli)command(process.execPath,[npmCli,...npmArgs],{cwd:dir});
        else {
            const cmdExe=join(process.env.SystemRoot||process.env.WINDIR||"C:\\Windows","System32","cmd.exe");
            const npmCmd=existsSync(join(nodeDir,"npm.cmd"))?join(nodeDir,"npm.cmd"):"npm.cmd";
            command(cmdExe,["/d","/s","/c",`"${[npmCmd,...npmArgs].map((a)=>`"${String(a).replace(/"/g,'""')}"`).join(" ")}"`],{cwd:dir,windowsVerbatimArguments:true});
        }
    }
    else command("npm",npmArgs,{cwd:dir});
    const db=join(dir,"node_modules/better-sqlite3");
    if(JSON.parse(readFileSync(join(db,"package.json"))).version!=="12.11.1")throw Error("SQL dependency changed");
    expand(fetchAsset("https://github.com/WiseLibs/better-sqlite3/releases/download/v12.11.1/better-sqlite3-v12.11.1-node-v137-"+platform+".tar.gz",sqliteHash),db);
}
