import {page,browser} from './base.mjs'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
const endpoint='https://api.github.com/repos/cgerjimmy-design/cger-canvas/releases/latest'
const repo='https://github.com/cgerjimmy-design/cger-canvas/releases'
const current=readFileSync('../VERSION','utf8').trim()
const next='v'+(Number(current.replace(/^v/,'').split('.')[0])+1)+'.10.0'
const files=['CGER-Canvas-Windows-Setup.exe','CGER-Canvas-macOS-universal.dmg','CGER-Canvas.html']
const asset=file=>({name:file,state:'uploaded',size:123,browser_download_url:repo+'/download/'+next+'/'+file})
const sample={tag_name:next,body:'下载修复说明 [原文](https://invalid.example) <img src=x>',draft:false,prerelease:false,assets:files.map(asset)}
const trigger=page.getByTitle('查看版本更新',{exact:true}).first()
const modal=page.getByRole('dialog').last()
const refresh=modal.getByRole('button',{name:'检查更新',exact:true})
const headers={'access-control-allow-origin':'*'}
let count=0,output=sample
await page.route(endpoint,route=>{
 const req=route.request()
 assert.equal(req.method(),'GET')
 assert(!req.headers().authorization && !req.headers().cookie && !req.headers().referer && !req.postData())
 count++
 return output?route.fulfill({json:output,headers}):route.fulfill({status:503,headers,body:''})
})
async function check(data) {
 output=data
 const wait=page.waitForResponse(endpoint)
 await refresh.click()
 await wait
 await refresh.waitFor({state:'visible'})
}
try {
 await page.addInitScript(()=>Object.defineProperty(navigator,'platform',{value:'Win32'}))
 await page.reload({timeout:45000})
 await page.getByText('新版本 '+next,{exact:true}).first().waitFor()
 assert.equal(count,1)
 await trigger.click()
 await refresh.waitFor()
 const links=modal.locator('a[href*="/releases/download/"]')
 assert.equal(await links.count(),3)
 assert.equal(await links.first().getAttribute('href'),asset(files[0]).browser_download_url)
 assert((await modal.innerText()).includes('下载修复说明'))
 assert.equal(await modal.locator('a[href*="invalid.example"], img[src="x"]').count(),0)
 if(process.env.CGER_UPDATE_SHOT)await modal.screenshot({path:'notice.png'})
 await check(null)
 assert((await modal.innerText()).includes('暂时无法检查更新'))
 assert((await trigger.innerText()).includes(next))
 await check({...sample,tag_name:current,assets:[]})
 assert.equal((await trigger.innerText()).trim(),current)
 assert((await modal.innerText()).includes('暂无更新'))
 await check({...sample,tag_name:'v0.0.1'})
 assert.equal(await links.count(),0)
 for (const invalid of [{prerelease:true},{draft:true},{tag_name:next+'-rc.1'}]){
   await check({...sample,...invalid})
   assert((await modal.innerText()).includes('暂时无法检查更新'))
   assert.equal(await links.count(),0)
 }
 await check({...sample,assets:[{...asset(files[0]),browser_download_url:'https://invalid.example/test.exe'},asset(files[1])]})
 assert.equal(await links.count(),1)
 assert.equal(await links.first().getAttribute('href'),asset(files[1]).browser_download_url)
 await page.keyboard.press('Escape')
 await modal.waitFor({state:'hidden'})
 const calls=count
 await page.getByRole('button',{name:'新建画布',exact:true}).first().click()
 await page.getByRole('button',{name:'分享画布',exact:true}).waitFor()
 await page.getByText('新版本 '+next,{exact:true}).first().waitFor()
 assert.equal(calls,count)
 console.log('PASS release notice, exact downloads, no credentials, invalid/draft/preview, outage and canvas navigation')
} finally { await browser.close() }
