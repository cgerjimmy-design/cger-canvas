"use strict";
const fs = require("node:fs"), path = require("node:path");
const { randomUUID, createHash } = require("node:crypto");
const { homedir } = require("node:os");
const layout = ["01-剧本","02-分镜","03-参考素材/角色","03-参考素材/场景","03-参考素材/道具","03-参考素材/动作视频","03-参考素材/声音参考","04-生成图片","05-生成视频","06-音频/对白与人声","06-音频/配乐","06-音频/音效","07-剪辑/工程","07-剪辑/字幕","08-成片","09-画布备份"];
const types = new Set("txt md srt vtt csv tsv json png jpg jpeg webp gif avif heic mp4 mov webm m4v wav m4a mp3 flac ogg aac".split(" "));
const uuid = /^[a-f0-9-]{36}$/i;
function ensure(value) {
    if (!value) throw Error("路径、文件或连接已变化。请重新选择。");
}
function component(name) {
    return typeof name === "string" && !/^[. ]|[. ]$|[\/\\:\x00-\x1f?"*|<>]|^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name) && !!name;
}
function check(dir) {
    ensure(fs.lstatSync(dir).isDirectory() && path.relative(fs.realpathSync.native(dir), dir) === "");
    return dir;
}
function within(root, parts = [], create = false) {
    let dir = check(root);
    for (const part of parts) {
        ensure(component(part));
        dir = path.join(dir, part);
        if (create && !fs.existsSync(dir)) fs.mkdirSync(dir);
        check(dir);
    }
    return dir;
}
function prepare(root) {
    for (const folder of layout) {
        let dir = check(root);
        for (const name of folder.split("/")) {
            dir = path.join(dir, name);
            if (!fs.existsSync(dir)) break;
            check(dir);
        }
    }
    for (const item of layout) within(root, item.split("/"), true);
}
const TRANSIENT_FS_LOCK_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));
function syncSleep(ms) {
    try { Atomics.wait(sleepBuffer, 0, 0, ms); } catch {}
}
function renameSyncWithRetry(from, to, attempts = 6, renameFn = fs.renameSync, sleepFn = syncSleep) {
    let delayMs = 15;
    for (let i = 0; ; i++) {
        try {
            renameFn(from, to);
            return;
        } catch (err) {
            if (!err || !TRANSIENT_FS_LOCK_CODES.has(err.code) || i + 1 >= attempts) throw err;
            sleepFn(delayMs);
            delayMs = Math.min(160, delayMs * 2);
        }
    }
}
function write(file, text) {
    const tmp = path.join(check(path.dirname(file)), "." + randomUUID());
    try {
        fs.writeFileSync(tmp, text, {flag:"wx", mode:0o600});
        renameSyncWithRetry(tmp, file);
    } finally { fs.rmSync(tmp, {force:true}); }
}
function fileInfo(file) {
    const st = fs.lstatSync(file);
    ensure(st.isFile() && st.nlink === 1);
    return st;
}
function createFiles(data, pick, reveal) {
    const streams = new Map();
    const box = path.join(homedir(), "CGER-Canvas-MCP");
    let nonce = "";
    function location(project) {
        ensure(typeof project === "string" && project);
        return path.join(data, "folder-" + createHash("sha256").update(project).digest("hex"));
    }
    function root(project) {
        const file = location(project);
        if (fs.existsSync(file)) {
            fileInfo(file);
            return check(fs.readFileSync(file, "utf8"));
        }
    }
    function close(id) {
        const f = streams.get(id);
        if (!f) return;
        streams.delete(id);
        if (f.fd !== undefined) fs.closeSync(f.fd);
        if (f.temp) fs.rmSync(f.temp, {force:true});
    }
    function transfer(dir, req, media) {
        const {id, project, bytes, modified, ext} = req;
        const key = (media ? "media" : project) + "/" + id;
        const op = req.op.replace(/^(media|folder)/,"");
        ensure(uuid.test(id));
        const existing = streams.get(key);
        if (op === "Abort") {close(key);return true;}
        if (op === "Read" || op === "Write") {
            ensure(!existing && Number.isSafeInteger(bytes) && bytes >= 0);
            const out = op === "Write";
            const name = out ? (media ? id : "CGER-" + randomUUID()) + "." + ext : req.filename || req.name;
            ensure(component(name) && types.has(path.extname(name).slice(1).toLowerCase()));
            const file = path.join(dir, name);
            const temp = out && path.join(dir,"." + randomUUID() + ".part");
            if (out) ensure(types.has(ext) && !fs.existsSync(file));
            else fileInfo(file);
            const fd = fs.openSync(temp || file, out ? "wx" : "r");
            const st = fs.fstatSync(fd);
            if (!out && (st.nlink !== 1 || st.size !== bytes || Math.floor(st.mtimeMs) !== modified)) {
                fs.closeSync(fd);ensure(false);
            }
            streams.set(key, {file, temp, fd, bytes, modified, count:0, dir, name});
            return true;
        }
        const f = existing;
        ensure(f && f.dir === dir);
        try {
            if (op === "Next" && !f.temp) {
                const b = Buffer.alloc(Math.min(f.bytes - f.count, 1024 * 1024));
                const count = fs.readSync(f.fd,b);
                ensure(count);
                f.count += count;
                return b.subarray(0,count).toString("base64");
            }
            if (op === "Put" && f.temp) {
                const b = Buffer.from(req.data, "base64");
                ensure(b.length && f.count + b.length <= f.bytes);
                fs.writeFileSync(f.fd,b);
                f.count += b.length;
                return true;
            }
            ensure((op === "Finish" || op === "End") && f.count === f.bytes);
            const st = fs.fstatSync(f.fd);
            ensure(st.size === f.bytes && st.nlink === 1 && (f.temp || Math.floor(st.mtimeMs) === f.modified));
            fs.closeSync(f.fd);
            f.fd = undefined;
            if (f.temp) fs.copyFileSync(f.temp, f.file, fs.constants.COPYFILE_EXCL);
            close(key);
            return f.name;
        } catch(e) {close(key);throw e;}
    }
    async function folder(req) {
        const {op,project,parts} = req;
        if (op === "folderPick") {
            const selected = await pick();
            if (!selected) return false;
            prepare(selected);
            write(location(project),selected);
            return true;
        }
        if (op === "folderForget") { fs.rmSync(location(project),{force:true});return true; }
        const base = root(project);
        if (!base && op === "folderList") return {entries:[]};
        ensure(base);
        if (op === "folderPrepare") {prepare(base);return true;}
        if (req.expectedRoot !== undefined) {
            ensure(req.expectedRoot === base || (process.platform === "win32" && path.win32.relative(req.expectedRoot, base) === ""));
        }
        const dir = within(base, parts);
        if (op === "folderReveal") return reveal(dir);
        if (op === "folderList") {
            const entries = [];
            for (const name of fs.readdirSync(dir)) {
                if (!component(name)) continue;
                const stat = fs.lstatSync(path.join(dir,name));
                if (stat.isDirectory()) entries.push({name, folder:true});
                else if (stat.isFile() && stat.nlink === 1 && types.has(path.extname(name).slice(1).toLowerCase()))
                    entries.push({name, bytes:stat.size, modified:Math.floor(stat.mtimeMs)});
            }
            return {root:base,entries};
        }
        return transfer(dir,req,false);
    }
    const ready = path.join(box, "ready.json");
    let cancelWait;
    function pollOrWait(instance) {
        // Arm first, scan second. Only link() consumes requests and checks the owner.
        ensure(!cancelWait);
        return new Promise((resolve, reject) => {
            let watcher, timer, finished = false;
            const finish = (cancel = false) => {
                if (finished) return;
                finished = true;
                clearTimeout(timer);
                watcher?.close();
                cancelWait = undefined;
                try {
                    resolve(cancel ? {idle:true} : link({op:"poll",instance}) || {idle:true});
                } catch (err) { reject(err); }
            };
            cancelWait = () => finish(true);
            timer = setTimeout(() => finish(), 260);
            try {
                watcher = fs.watch(box, (_, name) => {
                    if (!name || name === "ready.json" || /^q-[a-f0-9-]{36}\.json$/.test(name)) finish();
                });
                watcher.on("error", () => watcher.close());
                if (fs.readdirSync(box).some(name => /^q-[a-f0-9-]{36}\.json$/.test(name))) finish();
            } catch {
                // Keep the timeout and the same ownership checks if watching fails.
                watcher?.close();
            }
        });
    }
    function link(req) {
        const {op, instance, id} = req;
        if (op === "ready") {
            ensure(uuid.test(instance));
            fs.mkdirSync(box,{recursive:true,mode:0o700});
            for (const dir of ["inbox","outbox"]) within(box,[dir],true);
            write(ready,JSON.stringify({instance}));
            cancelWait?.();
            nonce=instance;
            return true;
        }
        check(box);
        fileInfo(ready);
        ensure(nonce && instance === nonce && JSON.parse(fs.readFileSync(ready,"utf8")).instance === nonce);
        if (op === "disconnect") {cancelWait?.();fs.unlinkSync(ready);nonce="";return true;}
        if (op === "folder") return reveal(box);
        if (op === "poll") {
            if (req.wait === true) return pollOrWait(instance);
            const name = fs.readdirSync(box).find(n=>/^q-[a-f0-9-]{36}\.json$/.test(n));
            if (!name) return false;
            const file = path.join(box,name);
            ensure(fileInfo(file).size <= 50*1024*1024);
            const text = fs.readFileSync(file, "utf8");
            fs.unlinkSync(file);
            return {id:name.slice(2,-5), text};
        }
        ensure(uuid.test(id));
        if (op === "result") { write(path.join(box,"r-"+id+".json"),req.text);return true;}
        ensure(op.startsWith("media"));
        const target = streams.get("media/"+id)?.dir;
        return transfer(target ? check(target) : within(box,[op==="mediaRead"?"inbox":"outbox"]),req,true);
    }
    return {folder,root,link,dispose() {
        cancelWait?.();
        for (const key of streams.keys()) close(key);
        if (nonce) try {link({op:"disconnect",instance:nonce});} catch {}
    }};
}
module.exports={createFiles,prepare,layout,renameSyncWithRetry};
