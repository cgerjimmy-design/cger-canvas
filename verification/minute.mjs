import {page,browser} from './base.mjs'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
const endpoint='https://api.github.com/repos/cgerjimmy-design/cger-canvas/releases/latest'
const pages='https://cgerjimmy-design.github.io/cger-canvas/version.txt'
const current=readFileSync('../VERSION','utf8').trim()
const next='v'+(Number(current.slice(1).split('.')[0])+1)+'.0.0'
const tag=page.getByTitle('查看版本更新',{exact:true}).first()
const headers={'Access-Control-Allow-Origin':'*'}
let hint=current,release=current,api=0,hints=[]
const win='CGER-Canvas-Windows-Setup.exe'
const assetUrl=ver=>'https://github.com/cgerjimmy-design/cger-canvas/releases/download/'+ver+'/'+win
const checkReq=req=>{
 assert.equal(req.method(),'GET')
 assert(!req.headers().authorization && !req.headers().cookie && !req.headers().referer && !req.postData())
}
const foreground=async state=>page.evaluate(value=>{
 window.notVisible=!value
 document.dispatchEvent(new Event('visibilitychange'))
 if(value)window.dispatchEvent(new Event('focus'))
},state)
const minute=async (count=1)=>page.evaluate(n=>{
 window.timeLeap+=60000*n
 for(const f of window.minuteChecks.values())f()
},count)
const probe=async f=>{
 // A rejected response may have its body discarded by Chromium.
 // Assert HTTP status and the actual fallback request instead of waiting for that body.
 const [res]=await Promise.all([page.waitForResponse(r=>r.url().startsWith(pages+'?m=')),f()])
 assert.equal(res.status(),hint===null?503:200)
 await page.waitForTimeout(100)
}
try {
 await page.addInitScript(()=>{
  const now=Date.now,interval=window.setInterval,clear=window.clearInterval
  window.minuteChecks=new Map()
  window.timeLeap=0
  Date.now=()=>now()+window.timeLeap
  Object.defineProperty(document,'hidden',{configurable:true,get:()=>!!window.notVisible})
  window.setInterval=(f,ms,...args)=>{
   if(ms!==60000)return interval(f,ms,...args)
   const id=interval(()=>{},ms)
   window.minuteChecks.set(id,()=>f(...args))
   return id
  }
  window.clearInterval=id=>{window.minuteChecks.delete(id);clear(id)}
 })
 await page.route(pages+'**',route=>{
  const req=route.request()
  checkReq(req)
  const url=new URL(req.url())
  assert.match(url.search,/^\?m=\d+$/)
  hints.push(Number(url.searchParams.get('m')))
  return route.fulfill({status:hint===null?503:200,body:hint??'',headers})
 })
 await page.route(endpoint,route=>{
  checkReq(route.request())
  api++
  return route.fulfill({json:{tag_name:release,body:'test',draft:false,prerelease:false,assets:[{name:win,state:'uploaded',size:123,browser_download_url:assetUrl(release)}]},headers})
 })
 await page.reload({timeout:45000})
 await tag.waitFor()
 await page.waitForTimeout(800)
 assert.equal(api,1)
 const offset=hints.length
 await probe(minute)
 await probe(minute)
 assert.equal(hints.length,offset+2)
 assert(hints.at(-1)>hints.at(-2))
 assert.equal(api,1)
 await foreground(false)
 hint=release=next
 await minute()
 await page.waitForTimeout(200)
 assert.equal(hints.length,offset+2)
 await probe(()=>foreground(true))
 await page.getByText('新版本 '+next,{exact:true}).first().waitFor()
 assert.equal(api,2)
 assert.equal(hints.length,offset+3)
 await probe(minute)
 assert.equal(api,2)
 await tag.click()
 const dlg=page.getByRole('dialog').last()
 assert.equal(await dlg.getByRole('link',{name:'下载 Windows 版'}).getAttribute('href'),assetUrl(next))
 await page.keyboard.press('Escape')
 hint='v9.0.0-rc.1'
 await probe(minute)
 assert.equal(api,2)
 hint=null
 const [fallback]=await Promise.all([page.waitForResponse(endpoint),probe(()=>minute(360))])
 assert.equal(fallback.status(),200)
 assert.equal(api,3)
 assert.equal((await tag.innerText()).trim(),'新版本 '+next)
 console.log('PASS minute poll, no tracking, hidden pause, foreground wake, static cache key, release verification, no duplicate GETs, fallback')
}finally{await browser.close()}
