import {page,browser} from './base.mjs'
import assert from 'node:assert/strict'
import {catalogItem} from './video-catalog.mjs'
const headers={'access-control-allow-origin':'*','access-control-allow-headers':'*','access-control-allow-methods':'GET,POST'}
const model=catalogItem('bd-seedance2.5','videos',5,'video',true)
const id='job_'+'a'.repeat(32)
let receipts=0,submission=''
let available="4.99"
let posts=0,queries=0,open=0,peak=0
const check=r=>r.headers().authorization==='Bearer test-cger-status'
const btn=(s,loc=page)=>loc.getByRole('button',{name:s,exact:true}).first()
try {
 await page.route('https://**/*',async route=>{
  const r=route.request(),path=new URL(r.url()).pathname
  const reply=(json,status=200)=>route.fulfill({headers,json,status})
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
  if(path==='/v1/balance')return reply({currency:'CNY',available_balance:available})
  if(r.method()==='POST'&&path==='/v1/videos'){
   assert.equal(r.postDataJSON().model,model.id)
   assert.equal(r.postDataJSON().billing,'count@A')
   assert(check(r))
   assert(r.headers()['idempotency-key'])
   posts++
   if(posts===2){submission=r.headers()['idempotency-key'];return route.abort()}
   return reply({id,status:'processing',review_required:true})
  }
  if(r.method()==='GET'&&path==='/v1/video-receipts'){
   assert(check(r))
   assert.equal(r.headers()['idempotency-key'],submission)
   if(++receipts===1)return route.abort()
   return reply({status:'failed',error:{message:'原提交回执已核实 FIXTURE'}})
  }
  if(r.method()==='GET'&&path==='/v1/videos/'+id){
   assert(check(r))
   assert.equal(r.headers().accept,'application/json; cger-wait=2.5')
   queries++;open++;peak=Math.max(peak,open)
   try{
    if(queries<=2)return await reply({id,status:'processing',review_required:true})
    if(queries===123)return await reply({error:{message:'temporary'}},503)
    if(queries===137)return await reply({status:'failed',error:{message:'模拟审核拒绝 FIXTURE'}})
    return await reply({status:'processing'})
   }finally{open--}
  }
  return route.abort()
 })
 await btn('API Key').click()
 const key=page.locator('input[type=password]').first()
 await key.fill('test-cger-status');await key.blur()
 await page.getByText('可用余额 ¥4.99',{exact:false}).first().waitFor()
 await page.getByText('已同步 1 个可用模型',{exact:true}).first().waitFor()
 await page.keyboard.press('Escape')
 await btn('新建画布').click()
 await btn('视频').click()
 const panel=page.locator('[data-node-panel]').first()
 await panel.locator('[contenteditable=true],textarea').first().fill('镜头缓慢推进')
 await page.evaluate(()=>{const f=window.setTimeout;window.setTimeout=(fn,t,...args)=>f(fn,t===2500?1:t,...args)})
 const original=page.locator('[data-node-id]').first()
 const time=original.locator('[data-generation-time]')
 await btn('生成',panel).click()
 await page.getByText(/可用余额不足，未提交生成/).first().waitFor()
 assert.equal(posts,0)
 assert.equal(await time.count(),0)
 assert.equal(await original.getByText("生成中",{exact:true}).count(),0)
 console.log('PASS low balance stopped before POST, loading or timestamp')
 available="5"
 const start=Date.now()
 await btn('生成',panel).click()
 await original.getByText(id,{exact:true}).waitFor()
 assert.equal(posts,1)
 const submitted=Number(await time.getAttribute("data-generation-time"))
 assert(submitted>=start && submitted<=Date.now())
 assert.match(await time.innerText(),/提交 .*\d{2}:\d{2}:\d{2}/)
 available="0"
 assert.equal(queries,1)
 assert.equal(await original.getByText('重试',{exact:true}).count(),0)
 const second=page.waitForResponse(r=>r.url().endsWith(id) && queries===2)
 await btn('立即查询',original).click()
 await second
 assert.equal(queries,2)
 await page.addInitScript(()=>{const f=window.setTimeout;window.setTimeout=(fn,t,...args)=>f(fn,t===2500?1:t,...args)})
 await page.reload({waitUntil:'domcontentloaded'})
 console.log('PASS review kept original ID, explicit refresh and reload')
 await page.locator('[data-node-id]').first().getByText(/模拟审核拒绝 FIXTURE/).first().waitFor({timeout:45000})
 assert.equal(posts,1)
 assert.equal(peak,1)
 assert.equal(queries,137)
 assert.equal(Number(await time.getAttribute("data-generation-time")),submitted)
 available="5"
 console.log("PASS timestamp kept on original job even with empty balance")
 console.log('PASS 1 POST, 137 serial reads including transient 503, rejection shown')
 await btn('重新生成',page.locator('[data-node-id]').first()).click()
 await page.locator('[data-node-id]').first().getByText(/原提交回执已核实 FIXTURE/).first().waitFor()
 assert.equal(posts,2)
 assert.equal(receipts,2)
 assert(Number(await time.getAttribute("data-generation-time"))>submitted)
 console.log('PASS POST reply and receipt lost, recovered via original receipt GET without duplicate order')
}finally{await browser.close()}
