const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),cp=require('node:child_process');
module.exports=async function verifyCodex({app,home,env,node}){
  const worker=path.join(app,'subscriptions.cjs');
  const script=path.join(home,'npm','node_modules','@openai','codex','bin','codex.js');
  fs.mkdirSync(path.dirname(script),{recursive:true});
  fs.writeFileSync(script,[
    "if(process.argv[2]==='--version'){console.log('codex-cli 1.0.0');process.exit(0)}",
    "if(process.argv[2]!=='app-server'||process.argv.length!==3)process.exit(3)",
    "const reply={initialize:{},'account/read':{account:{type:'chatgpt'}},'model/list':{data:[{model:'mock-codex',isDefault:true}]},'account/rateLimits/read':{rateLimits:{primary:{usedPercent:25}}}}",
    "require('node:readline').createInterface({input:process.stdin}).on('line',l=>{let {id,method}=JSON.parse(l);if(id)console.log(JSON.stringify({id,result:reply[method]}))})"
  ].join('\n'));
  const run=()=>JSON.parse(cp.execFileSync(node,[worker],{env,cwd:home,encoding:'utf8',input:'{"op":"catalog","provider":"codex"}\n',timeout:30000}));
  const response=run();
  assert.equal(response.models?.[0]?.id,'mock-codex',response.error);
  assert.equal(response.windows[0].remaining,75);
  fs.writeFileSync(script,fs.readFileSync(script,'utf8').replace("account:{type:'chatgpt'}","account:null"));
  assert.match(run().error,/未登录 Codex/);
  fs.unlinkSync(script);
  assert.match(run().error,/未找到可用的 Codex CLI/);
  console.log("PASS Windows isolated Codex CLI fixture, stdio account/model/catalog, no model generation");
  const runtime=path.join(home,'OpenAI','Codex','bin','8aaf1547b825b104');
  fs.mkdirSync(runtime,{recursive:true});
  fs.copyFileSync(node,path.join(runtime,'codex.exe'));
  const probe="require("+JSON.stringify(path.join(app,'codex.cjs'))+").cli(process.env).then(file=>console.log(file || 'declined'))";
  const detected=cp.execFileSync(node,['-e',probe],{env,encoding:'utf8'}).trim();
  assert.equal(detected,'declined');
  console.log("PASS Microsoft Store path fixture rejects a non-Codex executable");
  // Gate all external process launches for the installer test. Never install software on the runner.
  const scripts=[],pages=[];
  const original=cp.execFile;
  const stub=async(file,args,opts)=>{
    assert.equal(opts.shell,false);
    assert.match(file,/powershell\.exe$/i);
    scripts.push(args.at(-1));
    if(scripts.length>3)throw Object.assign(new Error("not installed"),{code:81});
    return {stdout:""};
  };
  const fake=()=>{throw Error("unexpected child")};
  fake[require('node:util').promisify.custom]=stub;
  let installer;
  try{
    cp.execFile=fake;
    installer=require(path.join(app,"codex.cjs"));
  }finally{cp.execFile=original;}
  const yes=async()=>{}, shell={openExternal:async url=>pages.push(url)};
  await assert.rejects(installer.install('cli',async()=>{throw Error('cancel')},shell),/cancel/);
  assert.equal(scripts.length,0);
  for(const [name,id] of [['desktop','9PLM9XGG6VKS'],['cli','OpenAI.Codex'],['node','OpenJS.NodeJS.LTS']]){
    await installer.install(name,yes,shell);
    assert(scripts.at(-1).includes('install --id '+id+' --exact --source '+(name==='desktop'?'msstore':'winget')+' --no-upgrade'));
  }
  await assert.rejects(installer.install('cli',yes,shell),/WinGet/);
  await assert.rejects(installer.install('desktop',yes,shell),/微软商店/);
  assert.deepEqual(pages,['https://apps.microsoft.com/detail/9NBLGGH4NNS1','https://apps.microsoft.com/detail/9PLM9XGG6VKS']);
  console.log("PASS Windows simulated WinGet consent, exact packages and missing WinGet Store fallback");
};
