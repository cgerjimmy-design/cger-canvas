import {chromium} from 'playwright'
import {pathToFileURL} from 'node:url'
import assert from 'node:assert/strict'
const url=pathToFileURL(process.cwd()+'/local.html').href, tutorial='https://www.bilibili.com/video/BV1BTyMz1E3N/'
const browser=await chromium.launch({headless:true})
try {
for(const preset of [true,false]){
 const label=preset?'mac-preset':'public'
 const ctx=await browser.newContext({colorScheme:preset?'dark':'light',viewport:{width:1310,height:872},userAgent:preset?undefined:'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/138.0 Safari/537.36'})
 const consoleLinks=[["腾讯云 COS 控制台","https://console.cloud.tencent.com/cos/bucket"],["阿里云 OSS 控制台","https://oss.console.aliyun.com/"]]
 let linkHit=0
 await ctx.route('**/*',r=>{
  let u=r.request().url()
  if(consoleLinks.some(([,href])=>u===href))return r.fulfill({body:"<title>console</title>",contentType:"text/html"})
  if(u===tutorial){linkHit++;return r.fulfill({contentType:"text/html",body:"<title>expected URL</title>"})}
  return u.startsWith("http")?r.abort():r.continue()
 })
 const page=await ctx.newPage()
 page.setDefaultTimeout(20000)
 page.on('pageerror',e=>console.log('pageerror',e.message.slice(0,90)))
 await page.addInitScript(preset=>{
  window.mock={read:0,write:0,preset:0}
  if(preset){
  window.canvasCOSHost='fixture.cos.ap-shanghai.myqcloud.com';window.canvasCOSPrefix='preset'
  window.webkit={messageHandlers:{canvasCOS:{postMessage:()=>{window.mock.preset++;throw Error('preset should not be called')}}}}
  }
  const fetch0=window.fetch;let bytes
  window.fetch=async(u,o)=>{
   let addr=String(u)
   if(addr.startsWith('https://cger-demo-1250000000.cos.ap-guangzhou.myqcloud.com/')){
    const uri=new URL(addr)
    if(o?.method==='PUT'){
     window.mock.write++;window.mock.path=uri.pathname
     window.mock.auth=new Headers(o.headers).has('Authorization')
     bytes=o.body;return new Response('',{status:200})
    }
    if(window.mock.fail)return new Response("wrong");window.mock.read++;window.mock.signed=uri.searchParams.has('X-Amz-Signature');return new Response(bytes)
   }
   if(addr.startsWith('https://film-fixture.oss-cn-hangzhou.aliyuncs.com/')){
    const url=new URL(addr)
    const valid=url.searchParams.get('x-oss-signature-version')==='OSS4-HMAC-SHA256'&&url.searchParams.get("x-oss-signature")?.length===64&&url.searchParams.get('x-oss-credential')?.includes('/cn-hangzhou/oss/')&&url.searchParams.get("x-oss-security-token")==="STSTEST"&&!addr.includes('FAKE_SECRET')
    if(!valid)throw Error('signature')
    if(o?.method==='PUT'){bytes=o.body;window.mock.oss=1;window.mock.put=addr;return new Response('',{status:200})}
    window.mock.oss++;window.mock.get=addr;return new Response(bytes)
   }
   return fetch0(u,o)
  }
 },preset)
 const btn=name=>page.getByRole('button',{name,exact:true}).first(),f=name=>page.locator('#object-storage-'+name),mac=page.locator('#use-mac-cos')
 async function open(){
  await btn('对象存储').click()
  await f('region').waitFor()
  await page.waitForTimeout(290)
 }
 await page.goto(url,{waitUntil:'domcontentloaded',timeout:30000})
 await open()
 const dlg=page.getByRole('dialog').last()
 await dlg.screenshot({path:label+'.png'})
 const links=dlg.getByRole("group",{name:"存储控制台与教程"})
 const checkLinks=async()=>{
   for(const [name,href] of consoleLinks){
     const a=links.getByRole("link",{name,exact:true})
     assert.equal(await a.getAttribute("href"),href)
     assert.equal(await a.getAttribute("rel"),"noopener noreferrer")
     const [newTab]=await Promise.all([ctx.waitForEvent("page"),a.click()])
     await newTab.waitForLoadState("domcontentloaded")
     assert.equal(newTab.url(),href)
     assert.equal(await newTab.evaluate(()=>window.opener===null),true)
     await newTab.close()
   }
 }
 await checkLinks()
 console.log("PASS cloud console buttons, exact COS/OSS navigation and isolated tabs",label)
 const link=page.getByRole('link',{name:'教程',exact:true})
 assert.equal(await link.getAttribute('href'),tutorial)
 const [tab]=await Promise.all([ctx.waitForEvent('page',{timeout:5000}),link.click()])
 await tab.waitForLoadState('domcontentloaded');assert.equal(tab.url(),tutorial);assert.equal(linkHit,1);await tab.close()
 assert(!(await dlg.innerText()).includes('bilibili.com'))
 console.log('PASS',label,'direct tutorial click',tutorial)
 const vals={region:'ap-guangzhou',bucket:'cger-demo-1250000000',endpoint:'https://cos.ap-guangzhou.myqcloud.com',prefix:'fixtures',accessKeyId:'TEST_ID',secretAccessKey:'TEST_SECRET',expiresSeconds:'7200'}
 assert.equal(await mac.count(),Number(preset))
 if(preset)assert.equal(await mac.getAttribute('aria-checked'),'true')
 for(const [key,value] of Object.entries(vals)){
   assert(await f(key).isVisible()&&await f(key).isEditable(),key)
   if(key==='endpoint'){await btn('填入腾讯云 COS 地址').click();assert.equal(await f(key).inputValue(),value)}
   else await f(key).fill(value)
 }
 assert.equal(await f('path-style').getAttribute('aria-checked'),'false')
 for(const key of ['accessKeyId','secretAccessKey'])assert.equal(await f(key).getAttribute('type'),'password')
 await f('signed').click();assert.equal(await f('publicBaseUrl').inputValue(),'https://cger-demo-1250000000.cos.ap-guangzhou.myqcloud.com')
 await f('publicBaseUrl').fill('https://preview.example.com');await f('signed').click()
 await btn('测试上传和回读').click()
 await page.getByText(/写入和回读内容一致/).first().waitFor({timeout:12000}).catch(async e=>{console.log((await dlg.innerText()).slice(-250));throw e})
 const light=state=>dlg.locator('[data-connection="'+state+'"]').first().waitFor()
 const badge=()=>page.locator('[data-active-bucket]').count()
 await light("connected")
 const green=await dlg.locator('[data-connection="connected"] > span').first().evaluate(el=>[getComputedStyle(el).backgroundColor,el.getBoundingClientRect().width])
 console.log("green",green)
 assert(green[1]>0&&green[0]!=='rgba(0, 0, 0, 0)')
 assert.equal(await badge(),preset?0:1)
 const m=await page.evaluate(()=>window.mock)
 assert.equal(m.preset,0);assert.equal(m.write,1);assert.equal(m.read,1);assert(m.auth&&m.signed&&m.path.startsWith('/fixtures/'))
 if(preset){assert.equal(await mac.getAttribute('aria-checked'),'true');await btn('启用我的存储桶').click();await page.locator('#use-mac-cos[aria-checked="false"]').waitFor()}
 await light('connected')
 assert.equal(await badge(),1)
 await page.keyboard.press('Escape');await dlg.waitFor({state:'hidden'})
 await open()
 await light('connected')
 await page.evaluate(()=>window.mock.fail=true)
 await btn('测试上传和回读').click();await light("failed");assert.equal(await badge(),0)
 await page.evaluate(()=>window.mock.fail=false)
 await btn('测试上传和回读').click();await light("connected")
 await f('secretAccessKey').fill('changed');await light("unknown");assert.equal(await badge(),0)
 await f('secretAccessKey').fill(vals.secretAccessKey)
 await btn('测试上传和回读').click();await light("connected")
 await ctx.setOffline(true);await light("offline");assert.equal(await badge(),0)
 await ctx.setOffline(false);await light("unknown")
 console.log("PASS green only for verified active bucket, session, bad read, key edit, offline",label)
 await page.keyboard.press('Escape');await dlg.waitFor({state:'hidden'})
 await page.reload({waitUntil:'domcontentloaded',timeout:30000}); await open()
 if(preset)assert.equal(await mac.getAttribute('aria-checked'),'false')
 for(const [key,value] of Object.entries(vals))assert.equal(await f(key).inputValue(),value,key)
 await f('signed').click();assert.equal(await f('publicBaseUrl').inputValue(),'https://preview.example.com')
 await page.setViewportSize({width:670,height:718})
 await page.waitForTimeout(250)
 await dlg.screenshot({path:label+'-compact.png'})
 const ok=await dlg.evaluate(e=>Array.from(e.querySelectorAll('input[id^="object-storage-"]')).every(i=>i.getBoundingClientRect().right<=e.getBoundingClientRect().right+1))
 assert(ok)
 console.log('PASS',label,'fields, hidden credentials, COS autofill, signed mock PUT/GET direct to personal bucket, mode, reload, compact')
 await btn('阿里云 OSS').click();await page.getByRole("button",{name:"阿里云 OSS",exact:true,pressed:true}).waitFor()
 await checkLinks()
 assert.equal(await page.getByRole("button",{name:"阿里云 OSS",exact:true}).getAttribute("aria-pressed"),"true")
 assert.equal(await f('accessKeyId').inputValue(),'')
 await f('region').fill('oss-cn-hangzhou');await f('bucket').fill('film-fixture');await f('prefix').fill('短剧/第 1 集')
 assert.equal(await f('endpoint').inputValue(),'https://oss-cn-hangzhou.aliyuncs.com')
 await f('accessKeyId').fill("DEMOACCESS");await f('secretAccessKey').fill("FAKE_SECRET")
 await page.locator('#oss-sts').fill("STSTEST")
 await btn('测试上传和回读').click()
 await page.getByText(/写入和回读内容一致/).first().waitFor({timeout:12000}).catch(async e=>{console.log((await dlg.innerText()).slice(-270));throw e})
 await light("connected");assert.equal(await badge(),1);console.log("PASS OSS green");const oss=await page.evaluate(()=>window.mock);assert.equal(oss.oss,2)
 assert(decodeURIComponent(new URL(oss.get).pathname).startsWith('/短剧/第 1 集/'))
 await dlg.screenshot({path:label+'-oss.png'})
 await btn('腾讯云 COS / S3').click();await page.getByRole("button",{name:"腾讯云 COS / S3",exact:true,pressed:true}).waitFor();assert.equal(await f('accessKeyId').inputValue(),vals.accessKeyId)
 await btn('阿里云 OSS').click();await page.getByRole("button",{name:"阿里云 OSS",exact:true,pressed:true}).waitFor();assert.equal(await f('accessKeyId').inputValue(),'DEMOACCESS')
 await page.reload({waitUntil:'domcontentloaded',timeout:30000});await open()
 assert.equal(await f('bucket').inputValue(),'film-fixture')
 await btn('腾讯云 COS / S3').click();await page.getByRole("button",{name:"腾讯云 COS / S3",exact:true,pressed:true}).waitFor();assert.equal(await f('accessKeyId').inputValue(),vals.accessKeyId)
 console.log('PASS OSS V4 PUT GET STS Chinese path and switching isolated profiles',label)
 await ctx.close()
}
}finally{await browser.close()}
