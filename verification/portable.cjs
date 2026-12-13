const assert=require("node:assert/strict");
const fs=require("node:fs"), path=require("node:path"), os=require("node:os"), cp=require("node:child_process");
const {createFiles,layout}=require("../apps/web/windows/files.cjs");
const {randomUUID}=require("node:crypto");
const tmp=fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()),"画布 验证-"));
const base=path.join(tmp,"剧本 版本 1"),dir=path.join(tmp,"配置");
fs.mkdirSync(base);fs.mkdirSync(dir);fs.writeFileSync(path.join(base,"保留.txt"),"原件");
(async()=>{
  const files=createFiles(dir,async()=>base,async()=>true);
  const f=(op,r={})=>files.folder({op:"folder"+op,project:"new",...r});
  assert(await f("Pick"));assert.equal((await f("List")).entries.filter(i=>i.folder).length,9);
  for(const rel of layout)assert(fs.statSync(path.join(base,rel)).isDirectory());
  await f("Prepare");assert.equal(fs.readFileSync(path.join(base,"保留.txt"),"utf8"),"原件");
  assert.deepEqual(await f("List",{project:"other"}),{entries:[]});
  const id=randomUUID(),parts=["01-剧本"],buf=Buffer.from("你好，画布！"),bytes=buf.length;
  await f("Write",{id,parts,ext:"txt",bytes});await f("Put",{id,parts,data:buf.toString("base64")});
  const name=await f("Finish",{id,parts});
  const entry=(await f("List",{parts})).entries.find(item=>item.name===name);
  await f("Read",{id,parts,...entry});
  assert.equal(await f("Next",{id,parts}),buf.toString("base64"));await f("Finish",{id,parts});
  await assert.rejects(f("List",{parts:[".."]}));
  fs.symlinkSync(dir,path.join(base,"链接"),process.platform==="win32"?"junction":"dir");
  await assert.rejects(f("List",{parts:["链接"]}));
  await f("Forget");assert.equal(fs.readFileSync(path.join(base,"保留.txt"),"utf8"),"原件");
  console.log("PASS",process.platform,"project isolation, nine folders, Unicode roundtrip, link isolation");
  files.dispose();
  if(process.argv[2]){
    const app=path.resolve(process.argv[2]);
    const runtime=path.join(app,"runtime",process.platform+"-"+process.arch);
    const node=path.join(runtime,process.platform==="win32"?"node.exe":"node");
    const home=path.join(tmp,"独立用户");fs.mkdirSync(home);
    const env={HOME:home,USERPROFILE:home,LANG:"zh_CN.UTF-8",USER:"test",PATH:path.dirname(node)+path.delimiter+(process.platform==="win32"?path.join(process.env.SystemRoot,"System32"):"/usr/bin:/bin"),MCODE_DISABLE_TELEMETRY:"1"};
    if(process.platform==="win32")Object.assign(env,{SystemRoot:process.env.SystemRoot,ProgramFiles:process.env.ProgramFiles,APPDATA:home,LOCALAPPDATA:home,USERNAME:"test",TEMP:tmp,TMP:tmp});
    const run=(args,input="")=>cp.execFileSync(node,args,{env,input,cwd:tmp,encoding:"utf8"});
    assert.match(run([path.join(runtime,"node_modules/@minimax-ai/code/cli.js"),"--version"]),/0\.8\.8/);
    const db=path.join(runtime,"node_modules","better-sqlite3");
    run(["-e","const db=require("+JSON.stringify(db)+")(':memory:');db.prepare('SELECT 1').get();db.close()"]);
    for(const provider of ["doubao","minimax"]){
      const data=JSON.parse(run([path.join(app,"subscriptions.cjs")],JSON.stringify({provider,op:"catalog"})+"\n"));
      if(provider==="doubao")assert.match(data.error,/豆包/);
      else assert(data.models?.length || /登录|订阅|Token Plan/.test(data.error),data.error);
      console.log("PASS",provider,"clean account",data.models?.length||data.error);
    }
    if(process.platform==="win32")await require("./windows-codex.cjs")({app,home,env,node});
    console.log("PASS bundled Node and official mcode runtime");
  }
})().finally(()=>fs.rmSync(tmp,{recursive:true,force:true})).catch(e=>{console.error(e);process.exitCode=1});
