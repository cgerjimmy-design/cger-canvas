import {page,browser,show} from './base.mjs'
import {resolve,join} from 'node:path'
import {mkdtempSync,readFileSync,existsSync,writeFileSync,mkdirSync,readdirSync} from 'node:fs'
import assert from 'node:assert/strict'
import {createFiles} from '../apps/web/windows/files.cjs'
const dir=mkdtempSync(resolve('save-')), root=join(dir,'项目 · 第一组'), another=join(dir,'项目 · 第二组')
for (const d of [root,another]) mkdirSync(d)
let current=root
const disk=createFiles(dir,()=>current,()=>true)
let bad=false,reqs=[]
const btn=n=>page.getByRole('button',{name:n,exact:true}).first()
const update=async()=>{await page.reload({waitUntil:'domcontentloaded',timeout:45000});await btn('分享画布').waitFor()}
const get=(dir,cat)=>readdirSync(join(dir,cat)).filter(n=>n.startsWith('CGER-')).map(n=>readFileSync(join(dir,cat,n)))
const until=async fn=>{for(let i=0;i<250;i++){if(await fn())return;await page.waitForTimeout(40)}throw Error('condition failed: '+fn)}
const [img,video]=(await page.evaluate(async()=>{
 const canvas=document.createElement('canvas')
 canvas.width=180;canvas.height=120
 const ctx=canvas.getContext('2d')
 ctx.fillStyle='#304865';ctx.fillRect(0,0,180,120)
 const frame=await new Promise(resolve=>canvas.toBlob(resolve,'image/png'))
 const stream=canvas.captureStream(20),recorder=new MediaRecorder(stream,{mimeType:'video/webm'})
 const output=new Promise(resolve=>recorder.ondataavailable=e=>resolve(e.data))
 recorder.start()
 for(let i=0;i<10;i++){
  ctx.fillStyle='#c06644';ctx.fillRect(5*i,8,5,12)
  await new Promise(resolve=>requestAnimationFrame(resolve))
 }
 recorder.stop()
 const clip=await output
 stream.getTracks().forEach(t=>t.stop())
 return Promise.all([frame,clip].map(async f=>Array.from(new Uint8Array(await f.arrayBuffer()))))
})).map(x=>Buffer.from(x))
assert(video.length)
const second=Buffer.concat([img,Buffer.from('ALT')])
const wav=Buffer.from('UklGRigAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQQAAACAgoGA','base64')
await page.exposeFunction('bridgeForVerification',async req=>{
 reqs.push(req.op)
 if(req.op==='folderPut'&&bad)throw Error('simulated disk failure')
 if(req.op.startsWith("folder"))return disk.folder(req)
 return null
})
await page.addInitScript(()=>{window.webkit={messageHandlers:{canvasSubscriptions:{postMessage:r=>bridgeForVerification(r)}}}})
await page.route('https://**/*',route=>route.abort())
page.setDefaultTimeout(20000)
const status=()=>btn('生成结果本机保存')
const insert=async(data)=>page.evaluate(async data=>{
 const get=r=>new Promise((ok,no)=>{r.onsuccess=()=>ok(r.result);r.onerror=()=>no(r.error)})
 const db=await get(indexedDB.open('infinite-canvas-v1'))
 const tx=db.transaction(['projects_v1','image_files','media_files'],'readwrite')
 const projects=tx.objectStore('projects_v1'),[p]=await get(projects.getAll())
 const save=(id,kind,base64,mime)=>{
   const key=(kind==='image'?'image:':'file:')+id
   tx.objectStore(kind==='image'?'image_files':'media_files').put(new Blob([Uint8Array.from(atob(base64),c=>c.charCodeAt(0))],{type:mime}),key)
   return {storageKey:key,mimeType:mime,status:'success'}
 }
 const make=(id,type,m)=>({id,type,title:id,position:{x:500,y:230},width:300,height:220,metadata:{model:"fixture",status:"success",...m}})
 if(data.extra)p.nodes.push(make('extra','text',{content:'第二段结果'}))
 else{
   const image=save('one','image',data.img,'image/png'),other=save('two','image',data.second,'image/png')
   p.nodes=[make('img','image',{...image,images:[image,other].map((x,i)=>({...x,content:'',bytes:1,naturalWidth:2,naturalHeight:2,id:'slot'+i}))}),
    make('vid','video',save('clip','video',data.video,'video/webm')),
    make('aud','audio',save('sound','audio',data.wav,'audio/wav')),
    make('txt','text',{content:'剧本文字',texts:[{id:'tx1',content:'剧本文字',status:'success'},{id:'tx2',content:'独立分镜',status:'success'}]})]
 }
 projects.put(p,p.id);await new Promise((ok,no)=>{tx.oncomplete=ok;tx.onerror=no});db.close()
},data)
try{
 await page.reload({waitUntil:'domcontentloaded',timeout:45000})
 await btn('新建画布').click();await btn('分享画布').waitFor()
 await btn('关闭磁盘提示').waitFor()

 await btn('设置保存位置').click()
 await btn('选择项目文件夹').click()
 await btn('更换文件夹').waitFor()
 await page.keyboard.press('Escape')
 console.log('PASS new project warning, bound')
 await page.locator('[data-originals-status]').waitFor()
 await insert(Object.fromEntries(Object.entries({img,second,video,wav}).map(([k,v])=>[k,v.toString('base64')])))
 await update()
 await until(()=>get(root,'01-剧本').length===2)
 await status().click()
 await page.getByText('项目目录已保存 6 / 6 项',{exact:true}).waitFor()

 const verify=dir=>{
  const imgs=get(dir,'04-生成图片')
  assert.equal(imgs.length,2)
  assert(imgs.some(x=>img.equals(x))&&imgs.some(x=>second.equals(x)))
  assert.deepEqual(get(dir,'05-生成视频'),[video])
  assert.deepEqual(get(dir,'06-音频'),[wav])
  assert.deepEqual(get(dir,'01-剧本').map(b=>b.toString()).sort(),['剧本文字','独立分镜'].sort())
 }
 verify(root)
 console.log('PASS 6 files, videos, 2 image slots, audio, 2 texts exactly match')
 await page.context().setOffline(true)
 await update();await status().click()
 await page.getByText('项目目录已保存 6 / 6 项',{exact:true}).waitFor()
 verify(root);assert.equal(reqs.filter(op=>op==='folderWrite').length,6)
 console.log('PASS offline reopen, zero duplicates')
 current=another
 await btn('更换文件夹').click()
 await until(()=>existsSync(join(another,'01-剧本'))&&get(another,'01-剧本').length===2)
 verify(another);verify(root)
 console.log('PASS rebind copies, previous directory unchanged')
 bad=true;await insert({extra:true});await update()
 await until(async()=>await status().innerText()==='待补存')
 assert.equal(get(another,'01-剧本').length,2)
 assert(!readdirSync(join(another,'01-剧本')).some(f=>f.endsWith('.part')))
 bad=false;await status().click();await btn('检查并补存').click()
 await page.getByText('项目目录已保存 7 / 7 项',{exact:true}).waitFor()
 assert.equal(get(another,'01-剧本').length,3)
 assert.equal(get(root,'01-剧本').length,2)
 console.log('PASS write failure, no orphan part, no false success, idempotent recovery')
 const vpath=join(another,'05-生成视频',readdirSync(join(another,'05-生成视频'))[0])
 writeFileSync(vpath,'simulated external change')
 await btn('检查并补存').click()
 await until(()=>get(another,'05-生成视频').length===2)
 assert.equal(readFileSync(vpath,'utf8'),'simulated external change')
 assert(get(another,'05-生成视频').some(v=>video.equals(v)))
 console.log('PASS missing bytes restored without replacing other files')
}catch(e){console.error(String(e).slice(0,390));console.log('ops',reqs.slice(-10));await show();process.exitCode=1}
finally{disk.dispose();await browser.close()}
