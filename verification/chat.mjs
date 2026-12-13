import {browser,page} from './base.mjs'
import {readFileSync} from "node:fs"
import assert from 'node:assert/strict'
const b=name=>page.getByRole("button",{name,exact:true}).first()
const pane=page.locator('aside:has([aria-label="聊天内容"])'), pick=pane.getByLabel("官方客户端",{exact:true}), area=page.getByLabel('聊天内容')
await page.addInitScript(mini=>{
 window.trace={sent:[],copy:[],on:false}
 Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async t=>trace.copy.push(t)}})
 window.webkit={messageHandlers:{canvasSubscriptions:{postMessage:async r=>{
  if(r.op==='desktops')return ["doubao"]
  if(r.op==='catalog'){
   if(r.provider==='minimax')return mini
   if(r.provider==='doubao'&&!trace.on)throw new Error("请在豆包开启接单")
   return {plan:r.provider,models:[{id:r.provider,label:r.provider}],windows:[]}
  }
  if(r.op==='run'){trace.sent.push(r);return {model:r.model,text:'来自'+r.provider+'的回信'}}
  if(r.op==='open')return true
 }}}}
},JSON.parse(readFileSync('fixture.json','utf8')))
try{
 await page.reload({timeout:30000});await b('新建画布').click();await b('Agent').click()
 await pick.selectOption('minimax');let m=pane.getByLabel("Agent 订阅模型")
 await page.waitForFunction(()=>document.querySelector('[aria-label="Agent 订阅模型"]')?.length===4)
 await m.selectOption('MiniMax-M3');await pane.getByLabel("思考强度").selectOption('thinking')
 await area.fill('写一行字');await area.press('Enter');await pane.getByText('来自minimax的回信').first().waitFor()
 let trace=await page.evaluate(()=>window.trace)
 assert.equal(trace.sent[0].effort,"thinking");assert.equal(trace.sent[0].model,'MiniMax-M3');assert.equal(trace.copy.length,0)
 console.log("PASS MiniMax chat, variants and effort")
 await pick.selectOption('doubao');await b('复制接单指令并打开豆包').waitFor()
 await area.fill('请回复短句');await pane.screenshot({path:'doubao.png'})
 await b('复制接单指令并打开豆包').click()
 await page.evaluate(()=>window.trace.on=true)
 await b('检测并重连').click();await b('复制接单指令并打开豆包').waitFor({state:"hidden"})
 assert.equal(await area.inputValue(),'请回复短句')
 await area.press("Enter");await pane.getByText('来自doubao的回信').first().waitFor()
 trace=await page.evaluate(()=>window.trace)
 assert.equal(trace.sent.length,2);assert.equal(trace.sent[1].provider,"doubao");assert.equal(trace.copy.length,1)
 assert(!trace.copy[0].includes("请回复短句"))
 console.log("PASS Doubao offline, receive, draft, text return. No project copied")
} catch(e){console.log(e.stack.slice(0,380),(await pane.innerText({timeout:550}).catch(()=>'' )).slice(-230));await page.screenshot({path:'chat-fail.png'});process.exitCode=1}finally{await browser.close()}
