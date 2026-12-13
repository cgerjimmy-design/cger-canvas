"use strict";
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { randomUUID } = require("node:crypto");
const viewer = "https://cgerjimmy-design.github.io";
const allowedHeaders = new Set(["content-type","content-md5","authorization","x-amz-content-sha256","x-amz-date","x-amz-security-token","x-cos-security-token"]);
function check(condition) { if (!condition) throw Error("不支持此存储请求"); }
function validate({url,method,headers,viewer:read}) {
    const u = new URL(url);
    check(u.protocol==="https:" && !u.username && !u.password && !u.port && !u.hash);
    check(/^[a-z0-9-]+\.(cos\.[a-z0-9-]+\.myqcloud\.com|oss-[a-z0-9-]+\.aliyuncs\.com)$/.test(u.hostname));
    check(["GET","OPTIONS","PUT"].includes(method));
    const query = Array.from(u.searchParams.keys(), name=>name.toLowerCase());
    const config = u.pathname==="/" && query.includes("cors");
    const signed = /^(AWS4-HMAC-SHA256 |q-sign-algorithm=)/.test(headers.authorization||"") || query.includes("x-oss-signature");
    check(query.every(q=>q.startsWith("x-oss-") || q.startsWith("x-amz-") || (config && q==="cors")));
    check(config ? signed && method!=="OPTIONS" : u.pathname.length>1);
    check(method!=="PUT" || signed);
    for (const [key,value] of Object.entries(headers)) check(allowedHeaders.has(key) && typeof value==="string" && !/[\r\n]/.test(value));
    const out = {...headers};
    if(read) out.origin=viewer;
    if(method==="OPTIONS") out["access-control-request-method"]="GET";
    return {method,headers:out,credentials:"omit",redirect:"error"};
}

function createBucket(send=fetch) {
    const active = new Map();
    function discard(file) {
        if(!file) return;
        if(file.fd!==undefined) fs.closeSync(file.fd);
        fs.rmSync(file.name,{force:true});
    }
    async function handle(r) {
        const {op,id}=r;
        check(typeof id==="string" && /^[a-f0-9-]{36}$/i.test(id));
        let file=active.get(id);
        try {
            if(op==="begin"){
                check(!file && Number.isSafeInteger(r.size) && r.size>=0);
                const name=path.join(os.tmpdir(),"CGER-"+randomUUID());
                active.set(id,{name,size:r.size,offset:0,fd:fs.openSync(name,"wx",0o600)});
                return true;
            }
            if(op==="chunk"){
                check(file && file.offset===r.offset && typeof r.data==="string" && r.data.length<=1500000);
                const bytes=Buffer.from(r.data,"base64");
                check(file.offset+bytes.length<=file.size && fs.writeSync(file.fd,bytes)===bytes.length);
                return file.offset+=bytes.length;
            }
            active.delete(id);
            if(op==="cancel") return true;
            check(op==="send");
            const init=validate(r);
            check(init.method==="PUT" ? file && file.offset===file.size : !file);
            if(file) {
                fs.closeSync(file.fd);
                file.fd=undefined;
                init.body=await fs.openAsBlob(file.name);
            }
            const response=await send(r.url,init);
            return {status:response.status,origin:response.headers.get("access-control-allow-origin")||"",
                    data:Buffer.from(await response.arrayBuffer()).toString("base64")};
        } catch {
            active.delete(id);
            throw Error("存储请求未完成，请检查地址和网络。");
        } finally {
            if(!active.has(id)) discard(file);
        }
    }
    return {handle,dispose(){for(const f of active.values())discard(f);active.clear();}};
}
module.exports={createBucket};
