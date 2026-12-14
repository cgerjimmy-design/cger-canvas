import {page,browser,show} from "./base.mjs"
import assert from 'node:assert/strict'
const b=name=>page.getByRole('button',{name,exact:true}).first(), w=ms=>page.waitForTimeout(ms)
const panel=page.locator('.canvas-composer').first(), song=panel.locator('[data-google-music]'), nodes=page.locator('[data-node-id]'),pane=page.locator('aside:has([aria-label="聊天内容"])')
await page.addInitScript(()=>{
 window.out={called:[],copies:[]}
 Object.defineProperty(navigator,"clipboard",{configurable:true,value:{writeText:async t=>out.copies.push(t)}})
 window.webkit={messageHandlers:{canvasSubscriptions:{postMessage:async r=>{
   if(r.op==='catalog')return {plan:'pro',models:[{id:r.provider+'-test',label:'DEMO',primary:true,vision:true}],windows:[]}
   if(r.op==='desktops')return ['antigravity']
   if(r.op==='folderList')return {entries:[]}
   if(r.op==='open'||r.op==='run')out.called.push(r.op)
 }}}}
})
let requests=[]
page.on("dialog",d=>d.accept())
page.on("request",r=>{if(r.url().startsWith('http'))requests.push(r.url())})
try{
 await page.reload({timeout:30000});await b('新建画布').click();await b('Agent').click();await pane.getByLabel("官方客户端",{exact:true}).selectOption("antigravity");
 const t=page.getByLabel("聊天内容");await t.fill("试写带圆号的开场配乐");await pane.getByText("Google 音乐",{exact:false}).first().click();await song.waitFor();await w(650)
 assert((await panel.innerText()).includes("试写带圆号的开场配乐"))
 await b('仅复制').click()
 assert((await page.evaluate(()=>out.copies.at(-1))).includes("圆号"))
 assert.equal(await t.inputValue(),"试写带圆号的开场配乐")
 assert.equal((await page.evaluate(()=>out.called)).length,0)
 console.log("PASS Antigravity shortcut prepares draft, no CLI job, original input retained")
 await b('收起面板').click();await w(710);await b("切换到浅色主题").click();await w(300)
 await panel.screenshot({path:'light.png'})
 await b('音频').click();await w(470);if(!await panel.isVisible())await nodes.last().click()
 await panel.getByText("Google 音乐",{exact:true}).first().click();await song.waitFor()
 console.log("PASS regular audio switch")
 await b("模型工作台").click()
 await page.locator('.cw-panel').getByText('Google 音乐',{exact:true}).click()
 assert.deepEqual(requests.filter(url=>!/^https:\/\/cgerjimmy-design\.github\.io\/cger-canvas\/version\.txt\?m=\d+$/.test(url)),['https://api.github.com/repos/cgerjimmy-design/cger-canvas/releases/latest'])
}catch(e){console.log(e.stack.slice(0,490));await show();await page.screenshot({path:"routes-fail.png"});process.exitCode=1}
finally{await browser.close()}
