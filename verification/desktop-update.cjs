const assert = require('node:assert/strict')
const {join, resolve, basename, dirname} = require('node:path')
const fs = require('node:fs')
const {createHash} = require('node:crypto')
const {spawn,execFileSync} = require('node:child_process')
const {setTimeout:sleep} = require('node:timers/promises')
const up = require('../apps/web/mac/updates.cjs')
const sha = buf => createHash("sha256").update(buf).digest("hex")
async function test(){
 const root = fs.mkdtempSync(join(require('node:os').tmpdir(),'CGER 更新 '))
 const current = "1.0.0", next=fs.readFileSync('VERSION','utf8').trim().slice(1)
 const asset={state:'uploaded',name:up.file,browser_download_url:'https://github.com/cgerjimmy-design/cger-canvas/releases/download/v'+next+'/'+up.file,size:3,digest:'sha256:'+sha("abc")}
 const data={draft:false,prerelease:false,tag_name:"v"+next,assets:[asset]}
 for(const d of [{draft:true},{prerelease:true},{tag_name:'v0.1.1'},{assets:[asset,asset]},
     {assets:[{...asset,digest:''}]},{assets:[{...asset,browser_download_url:'https://invalid.example/x'}]}]){
   assert.throws(()=>up.release({...data,...d},current))
 }
 assert.throws(()=>up.release(data,next))
 const request=response=>async (url,opts)=>{
   assert.equal(opts.redirect,'manual')
   assert.equal(opts.credentials,'omit')
   return url===asset.browser_download_url?response():Response.json(data)
 }
 for(const response of [()=>new Response("abd"),()=>new Response("a"),()=>Response.redirect('https://invalid.example/')]){
   await assert.rejects(up.download(root,current,request(response)))
 }
 assert.deepEqual(fs.readdirSync(root),[])
 const info=await up.download(root,current,request(()=>new Response("abc")))
 await up.download(root,current,request(()=>assert.fail("cache missed")))
 const cached=join(root,info.sha+'-'+up.file)
 fs.writeFileSync(cached,'abc!')
 await assert.rejects(up.install(root,root,current,info,process.pid))
 const names=['current','new','old'].map(n=>join(root,n))
 fs.writeFileSync(names[0],'a')
 fs.writeFileSync(names[1],'b')
 assert.throws(()=>up.swap([names],()=>{throw Error('rejected')}))
 assert.equal(fs.readFileSync(names[0],'utf8'),'a')
 assert.equal(fs.readFileSync(names[1],'utf8'),'b')
 console.log('PASS official-only updates, cache, bad hashes, changed bytes, interrupted responses and rollback')
 if(process.env.GITHUB_ACTIONS!=='true'||process.env.CGER_VERIFY_WINDOWS_UPGRADE!=='1')return
 const win=process.platform==='win32'
 const app=win?join(process.env.LOCALAPPDATA,'CGER-Canvas'):join(process.env.RUNNER_TEMP,'CGER 无限画布.app')
 const resources=win?join(app,'desktop','resources','app'):join(app,'Contents','Resources')
 assert.equal(up.installed(app),next)
 const helper=join(resources,'updates.cjs')
 assert.equal(sha(fs.readFileSync(helper)),sha(fs.readFileSync('apps/web/mac/updates.cjs')))
 const html=sha(fs.readFileSync(join(resources,'canvas.html')))
 if(win){
    const pkg=join(resources,'package.json')
    fs.writeFileSync(pkg,JSON.stringify({...JSON.parse(fs.readFileSync(pkg)),version:current}))
 }else{
    execFileSync('/usr/bin/plutil',['-replace','CFBundleShortVersionString','-string',current,join(app,'Contents','Info.plist')])
 }
 assert.equal(up.installed(app),current)
 const source=resolve('dist/release',up.file)
 const receipt={next,size:fs.statSync(source).size,sha:sha(fs.readFileSync(source))}
 fs.copyFileSync(source,join(root,receipt.sha+'-'+up.file))
 const owner=spawn(process.execPath,['-e','process.stdin.resume()'],{stdio:['pipe','ignore','ignore']})
 const child=spawn(process.execPath,[helper,'install',root,app,current,JSON.stringify(receipt),String(owner.pid)],{stdio:'inherit',cwd:root})
 const finished=new Promise((res,rej)=>{child.once('error',rej);child.once('exit',res)})
 await sleep(2000)
 assert.equal(up.installed(app),current)
 owner.stdin.end()
 assert.equal(await finished,0)
 assert.equal(up.installed(app),next)
 assert.equal(sha(fs.readFileSync(join(resources,'canvas.html'))),html)
 const saved=fs.readdirSync(dirname(app)).filter(n=>n.startsWith('.cger-update-')).map(n=>join(dirname(app),n,'previous',win?'':basename(app)))
 assert.ok(saved.some(p=>fs.existsSync(p)&&up.installed(p)===current))
 console.log('PASS install actual package only after process exit, original retained, installed version and HTML verified')
}
test().catch(e=>{console.error(e);process.exit(1)})
