import {page,browser} from './base.mjs'
import assert from 'node:assert/strict'
import {catalogItem} from './video-catalog.mjs'
const headers={'access-control-allow-origin':'*','access-control-allow-headers':'*','access-control-allow-methods':'GET,POST'}
const model=catalogItem('bd-seedance2.5','videos',4.8,'video',true)
const id='job_'+'b'.repeat(32)
let posts=0,queries=0,downloads=0,receipt,releaseReceipt
const dismissed=new Promise(resolve=>{ releaseReceipt=resolve })
const btn=(s,loc=page)=>loc.getByRole('button',{name:s,exact:true}).first()
const original=page.locator('[data-node-id]').first()
const played=original.getByText('播放视频',{exact:true}).first()
try{
 // Use a fresh synthetic clip and a different URL for each completed query.
 const [,data]=(await page.evaluate(async()=>{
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
assert(data.length)
 await page.route('https://**/*',async route=>{
  const r=route.request(),path=new URL(r.url()).pathname
  const reply=(json,status=200)=>route.fulfill({headers,json,status}).catch(()=>{})
  if(r.method()==='OPTIONS')return route.fulfill({status:204,headers})
  if(path==='/v1/models'){
   assert.equal(new URL(r.url()).searchParams.get('view'),'lines')
   return reply({object:'list',data:[model]})
  }
  if(r.method()==='POST'&&path==='/v1/video-budgets'){
   const {action,spec}=r.postDataJSON()
   assert.equal(action,'preview')
   assert.equal(spec.model,model.id)
   assert.equal(spec.billing,'count@A')
   return reply({currency:'CNY',units:model.pricing.lines[0].pricing.duration_units[spec.resolution][spec.seconds],spec})
  }
  if(path==='/v1/models/'+model.id)return reply(model)
  if(path==='/v1/balance')return reply({currency:'CNY',available_balance:'99'})
  if(r.method()==='POST'&&path==='/v1/videos'){
   assert.equal(r.postDataJSON().model,model.id)
   assert.equal(r.postDataJSON().billing,'count@A')
   assert.equal(++posts,1)
   receipt=r.headers()['idempotency-key']
   return route.abort()
  }
  if(r.method()==='GET'&&path==='/v1/video-receipts'){
   assert.ok(receipt)
   assert.equal(r.headers()['idempotency-key'],receipt)
   assert.equal(r.headers().authorization,'Bearer test-recovery')
   queries++
   if(queries===1){await dismissed;return route.abort()}
   if(queries===2)return reply({status:'processing'})
   if(queries<=5)return reply({error:{message:'temporary'}},[0,0,0,504,429,500][queries])
   return reply({id,model:model.id,status:'completed',url:'https://cger.duckdns.org/media/'+id+'/'+queries+'/preview.mp4'})
  }
  if(path.startsWith('/media/')){
   downloads++
   assert.equal(path,'/media/'+id+'/'+queries+'/preview.mp4')
   assert.equal(queries,5+downloads)
   if(downloads===1)return route.abort()
   if(downloads===2)return route.fulfill({headers,contentType:"video/mp4",body:"<html>expired</html>"})
   if(downloads===3)return route.fulfill({headers,contentType:"video/webm",status:206,body:data.subarray(0,20)})
   if(downloads<=4)return reply({error:'Temporary'},503)
   return route.fulfill({headers,contentType:'video/webm',body:data}).catch(()=>{})
  }
  return route.abort()
 })
 await btn('API Key').click()
 const input=page.locator('input[type=password]').first()
 await input.fill('test-recovery');await input.blur()
 await page.getByText('已同步 1 个可用模型',{exact:true}).first().waitFor()
 await page.keyboard.press('Escape')
 await btn('新建画布').click()
 await btn('视频').click()
 const panel=page.locator('[data-node-panel]').first()
 await panel.locator('[contenteditable=true],textarea').first().fill('离线测试')
 await page.evaluate(()=>{
   Object.defineProperty(navigator,'onLine',{configurable:true,get:()=>false})
   HTMLCanvasElement.prototype.toBlob=function(){}
   const timer=window.setTimeout
   window.setTimeout=(fn,t,...args)=>timer(fn,t===2500?25:t,...args)
 })
 const lookup=page.waitForRequest(r=>r.method()==='GET' && new URL(r.url()).pathname==='/v1/video-receipts')
 await btn('生成',panel).click()
 // Dismiss the composer with a request in flight. This must not cancel the job.
 await lookup
 await page.mouse.click(160,220)
 await panel.waitFor({state:'detached'})
 releaseReceipt()
 await original.getByText('已生成 · 等待恢复后自动下载原视频',{exact:true}).first().waitFor()
 assert.equal(downloads,4)
 await page.evaluate(()=>{
   Object.defineProperty(navigator,'onLine',{configurable:true,get:()=>true})
   window.dispatchEvent(new Event('online'))
   window.dispatchEvent(new Event('canvas:system-resume'))
 })
 await played.waitFor({timeout:30000})
 assert.equal(posts,1)
 assert.equal(downloads,5)
 await played.click()
 await page.waitForFunction(()=>document.querySelector('[data-node-id] video')?.readyState>=2)
 const bytes=await original.locator('video').first().evaluate(async el=>{
   if(!el.currentSrc.startsWith('blob:'))throw Error('not a local video')
   return Array.from(new Uint8Array(await (await fetch(el.currentSrc)).arrayBuffer()))
 })
 assert.deepEqual(Buffer.from(bytes),data)
 console.log('PASS original order, no reload, three automatic retries, automatic reconnect download and local playback')
} finally {releaseReceipt();await browser.close()}
