"use strict";
// The renderer can request a check, never an installer, a digest or a path.
const fs = require("node:fs");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const { pipeline } = require("node:stream/promises");
const { execFileSync } = require("node:child_process");
const { setTimeout: sleep } = require("node:timers/promises");
const { join, dirname } = path;
const repo = "cgerjimmy-design/cger-canvas";
const win = process.platform === "win32";
const systemRoot = process.env.SystemRoot || process.env.WINDIR || "C:\\Windows";
const file = win ? "CGER-Canvas-Windows-Setup.exe" : "CGER-Canvas-macOS-universal.dmg";
const version = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const TRANSIENT_FS_LOCK_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));
function syncSleep(ms) {
    try { Atomics.wait(sleepBuffer, 0, 0, ms); } catch {}
}
function renameSyncWithRetry(from, to, attempts = 8, renameFn = fs.renameSync, sleepFn = syncSleep) {
    let delayMs = 25;
    for (let i = 0; ; i++) {
        try {
            renameFn(from, to);
            return;
        } catch (err) {
            if (!err || !TRANSIENT_FS_LOCK_CODES.has(err.code) || i + 1 >= attempts) throw err;
            sleepFn(delayMs);
            delayMs = Math.min(300, delayMs * 2);
        }
    }
}
function check(ok) { if (!ok) throw Error("Invalid update"); }
function newer(candidate, installed) {
    check(version.test(candidate) && version.test(installed));
    const a = candidate.split("."), b = installed.split(".");
    const i = a.findIndex((v, i) => v !== b[i]);
    return i >= 0 && BigInt(a[i]) > BigInt(b[i]);
}
function release(data, installed) {
    const tag = data.tag_name;
    check(data.draft === false && data.prerelease === false &&
        typeof tag === "string" && tag.startsWith("v") && newer(tag.slice(1), installed));
    const url = "https://github.com/" + repo + "/releases/download/" + tag + "/" + file;
    const assets = data.assets.filter(a => a.name === file);
    const a = assets[0];
    check(assets.length === 1 && a.state === "uploaded" && a.browser_download_url === url &&
        Number.isSafeInteger(a.size) && a.size > 0 && /^sha256:[a-f0-9]{64}$/.test(a.digest));
    return { url, size: a.size, sha: a.digest.slice(7), next: tag.slice(1) };
}
async function verified(name, info) {
    if (!fs.existsSync(name)) return false;
    const s = fs.lstatSync(name);
    if (!s.isFile() || s.size !== info.size) return false;
    const h = createHash("sha256");
    for await (const part of fs.createReadStream(name)) h.update(part);
    return h.digest("hex") === info.sha;
}
async function download(root, current, request = fetch) {
    const opts = { credentials: "omit", redirect: "manual", cache: "no-store" };
    const r = await request("https://api.github.com/repos/" + repo + "/releases/latest", opts);
    check(r.status === 200);
    const info = release(await r.json(), current);
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    const target = join(root, info.sha + "-" + file);
    if (await verified(target, info)) return info;
    const part = target + "." + randomUUID() + ".part";
    try {
        let response = await request(info.url, opts);
        if ([301,302,303,307,308].includes(response.status)) {
            const location = new URL(response.headers.get("location"));
            check(["https://release-assets.githubusercontent.com", "https://objects.githubusercontent.com"].includes(location.origin));
            response = await request(location.href, opts);
        }
        check(response.status === 200);
        await pipeline(response.body, fs.createWriteStream(part, { flags: "wx", mode: 0o600 }));
        check(await verified(part, info));
        renameSyncWithRetry(part, target);
        return info;
    } finally { fs.rmSync(part, {force: true}); }
}
const run = (cmd, ...args) => execFileSync(cmd, args, {windowsHide:true, encoding:"utf8", stdio:["ignore","pipe","ignore"]}).trim();
const plist = app => join(app, "Contents", "Info.plist");
const read = (app, key) => run("/usr/bin/plutil", "-extract", key, "raw", "-o", "-", plist(app));
function installed(app) {
    check(fs.lstatSync(app).isDirectory());
    if (!win) return read(app, "CFBundleShortVersionString");
    const pkg = JSON.parse(fs.readFileSync(join(app,"desktop","resources","app","package.json"),"utf8"));
    check(pkg.name === "cger-canvas" && fs.existsSync(join(app,"desktop","CGER-Canvas.exe")));
    return pkg.version;
}
function prepareMac(image, app, stage, next) {
    const mount = fs.mkdtempSync(join(require("node:os").tmpdir(),"cger-volume-")), bundle = join(stage, "new.app");
    const verify = p => run("/usr/bin/codesign","--verify","--deep","--strict",p);
    run("/usr/bin/hdiutil","attach","-readonly","-nobrowse","-mountpoint",mount,image);
    try {
        run("/usr/bin/ditto", join(mount,"CGER 无限画布.app"), bundle);
    } finally { run("/usr/bin/hdiutil","detach",mount); fs.rmdirSync(mount); }
    verify(bundle);
    const id = read(app,"CFBundleIdentifier");
    check(["design.cger.canvas","cn.local.CGERCanvas"].includes(id) &&
        read(bundle,"CFBundleIdentifier")==="design.cger.canvas" &&
        read(bundle,"CFBundleExecutable")==="Canvas" && installed(bundle)===next);
    // Preserve the personal edition's WebKit identity, URL schemes and local settings.
    if (id === "cn.local.CGERCanvas") {
        const settings = a => JSON.parse(run("/usr/bin/plutil","-convert","json","-o","-",plist(a)));
        const previous = settings(app), fresh = settings(bundle);
        for (const key of ["CFBundleIdentifier","CFBundleURLTypes","CanvasBucketHost","CanvasBucketPrefix","CGERMiniMaxCLI"]) {
            if (Object.hasOwn(previous,key)) fresh[key] = previous[key];
        }
        execFileSync("/usr/bin/plutil",["-convert","xml1","-o",plist(bundle),"-"], { input: JSON.stringify(fresh) });
        run("/usr/bin/codesign","--force","--sign","-",bundle);
        verify(bundle);
    }
    return bundle;
}
// Only application files move. Keep backups outside the application and data directories.
function swap(pairs, validate, renameFn = renameSyncWithRetry) {
    const undo = [];
    try {
        for (const [old, fresh, backup] of pairs) {
            if (fs.existsSync(old)) {
                renameFn(old,backup);
                undo.unshift([backup,old]);
            }
            renameFn(fresh,old);
            undo.unshift([old,fresh]);
        }
        validate();
    } catch (e) {
        for (const [from,to] of undo) renameFn(from,to);
        throw e;
    }
}
async function install(root, app, current, info, pid) {
    check(newer(info.next,current) && /^[a-f0-9]{64}$/.test(info.sha) && Number.isSafeInteger(pid) && pid > 0);
    const source = join(root, info.sha + "-" + file);
    check(await verified(source,info));
    while (true) {
        try { process.kill(pid, 0); } catch (e) { if (e.code==="ESRCH") break; throw e; }
        await sleep(200);
    }
    check(installed(app)===current);
    const stage = fs.mkdtempSync(join(dirname(app),".cger-update-"));
    const backup = join(stage,"previous");
    fs.mkdirSync(backup);
    let pairs;
    if (win) {
        const fresh = join(stage,"new");
        execFileSync(source,["/S","/STAGE","/D="+fresh],{windowsHide:true,windowsVerbatimArguments:true});
        check(installed(fresh)===info.next);
        pairs = ["Canvas.ico","CGER-Canvas.html","LICENSE.txt","Uninstall.exe","desktop"]
            .map(name=>[join(app,name),join(fresh,name),join(backup,name)]);
    } else {
        pairs = [[app,prepareMac(source,app,stage,info.next),join(backup,path.basename(app))]];
    }
    check(installed(app)===current);
    swap(pairs,()=>{
        check(installed(app)===info.next);
        if (win) run(join(systemRoot,"System32","reg.exe"),"add",
            "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\CGERCanvas",
            "/v","DisplayVersion","/t","REG_SZ","/d",info.next,"/f");
    });
    fs.rmSync(source,{force:true});
}
module.exports = { file, release, download, verified, swap, install, installed, renameSyncWithRetry };
if (require.main===module) {
    const [op,root,app,current,receipt,parent] = process.argv.slice(2);
    const error = join(root,"failed");
    (async()=>{
        check(installed(app)===current);
        if(op==="prepare") {
            const info = await download(root,current);
            const failed = fs.existsSync(error);
            fs.rmSync(error,{force:true});
            process.stdout.write(JSON.stringify({...info,failed}));
        } else {
            check(op==="install");
            await install(root,app,current,JSON.parse(receipt),Number(parent));
        }
    })().catch(()=>{
        if(op==="install") try {fs.writeFileSync(error,"1");} catch {}
        process.exitCode=1;
    });
}
