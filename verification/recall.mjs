import {browser,page,show} from './base.mjs'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
const b=name=>page.getByRole('button',{name,exact:true}).first()
const pane=page.locator('aside:has([aria-label="聊天内容"])')
const tab=name=>pane.getByRole('tab',{name,exact:true})
const wait=ms=>page.waitForTimeout(ms),area=page.getByLabel('聊天内容'),select=page.locator('#studio-section'),box=pane.locator('[data-studio-workflow] textarea')
const enter=async t=>{await area.fill(t);await area.press("Enter")}
const read=()=>page.evaluate(()=>window.mock.sent)
const chat=async text=>{
 const number=(await read()).length
 await enter(text)
 await page.waitForFunction(n=>window.mock.sent.length>n,number,{timeout:15000})
 await wait(330)
 return (await read()).at(-1)
}
await page.addInitScript(()=>{
 window.mock={sent:[],opens:[],copied:""}
 Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async text=>{window.mock.copied=text}}})
 window.webkit={messageHandlers:{canvasSubscriptions:{postMessage:async r=>{
  if(r.op==='catalog')return {plan:'pro',models:[{id:r.provider+'-test',label:'DEMO',primary:true,vision:true}],windows:[]}
  if(r.op==='desktops')return ['claude']
  if(r.op==='open'){window.mock.opens.push(r.provider);return true}
  if(r.op==='run'){window.mock.sent.push(r);return {model:r.model,text:"下一步 核对机位"+window.mock.sent.length}}
 }}}}
})
page.on("dialog", d=>d.accept())
const memory=page.locator('[data-project-memory]')
const waitEmpty=()=>page.waitForFunction(()=>document.querySelector('[aria-label="聊天内容"]')?.value==='')
const remember=async (s)=>{await enter('记住：'+s);await waitEmpty()}
const dialog=page.getByRole('dialog').last()
const preview=async text=>{await area.fill(text);await b('预览本轮记忆').click();await dialog.waitFor()}
const start=async()=>{await b('Agent').click();await pane.getByLabel('Agent 订阅模型').waitFor();await tab("记忆").click();await memory.waitFor();await tab("聊天").click()}
const newTitle="林夏·服装"
const radio=name=>pane.getByRole("radiogroup",{name:name==="蜂群"||name==="单次"?"协作方式":"任务类型"}).getByText(name,{exact:true})
page.setDefaultTimeout(20000)
const outer=()=>memory.getByRole('button',{name:/跨对话记忆/})
const db=title=>dialog.getByRole('button',{name:title,exact:true})
try{
 await page.reload({timeout:45000});await b('新建画布').click()
 const home=page.url().split('#')[0]+'#/'
 const relay=page.getByRole('link',{name:"打开 CGER 中转站 cger.duckdns.org"})
 await relay.waitFor()
 assert.equal(await relay.getAttribute("href"),'https://cger.duckdns.org/')
 assert.equal(await relay.getAttribute('rel'),'noopener noreferrer')
 for(const width of [1480,780,560]){
  await page.setViewportSize({width,height:865});await wait(280)
  const g=await relay.evaluate(el=>{let r=el.getBoundingClientRect(),end=document.querySelector('[data-application-action="builtin:agent"]').getBoundingClientRect();return {left:r.left,right:r.right,end:end.right,color:getComputedStyle(el).color,visible:el.innerText,covered:!el.contains(document.elementFromPoint(r.left+r.width/2,r.top+6))}})
  console.log('top',width,g)
  assert(!g.covered&&g.left>=0&&g.right<width&&g.end<=width&&g.visible.includes('cger.duckdns.org'))
  if(width===1480)await page.screenshot({path:"relay.png",clip:{x:700,y:0,width:780,height:80}})
 }
 await page.setViewportSize({width:1480,height:865})
 await start()
 await chat("定稿：安娜·服装：黑色长裙111")
 await chat("定稿：安娜·服装：雪色外套222")
 await tab('记忆').click();await outer().click()
 const tx=await dialog.innerText()
 console.log(tx.slice(0,265))
 assert(!tx.includes("黑色长裙111")&&tx.includes("雪色外套222"))
 await db("查原话").click()
 const search=dialog.getByLabel("搜索对话摘录");await search.fill("长裙111");await dialog.getByText(/黑色长裙111/).first().waitFor()
 await page.keyboard.press('Escape')
 await b('不从当前对话提取').click();await b('恢复整理当前对话').waitFor()
 assert((await outer().innerText()).includes('0 段进度'))
 await b('恢复整理当前对话').click();await b('不从当前对话提取').waitFor()
 await b("新对话").click()
 await area.fill("接着上次的工作继续")
 const hint=pane.getByRole("button",{name:/跨对话线索/})
 await hint.click();assert.equal(await dialog.getByRole("checkbox",{checked:true}).count(),0)
 await dialog.getByText(/助手记录（待核实）/).first().waitFor()
 await dialog.screenshot({path:"recall.png"})
 await dialog.getByRole('checkbox').first().check();await db("放入草稿 · 1").click()
 assert((await area.inputValue()).includes("雪色外套222")&&!(await area.inputValue()).includes("黑色长裙111"))
 assert.equal((await read()).length,2)
 await area.fill("安娜穿什么")
 await hint.click()
 assert((await dialog.innerText()).includes('雪色外套222'))
 await page.keyboard.press('Escape')
 const r=await chat("安娜穿什么");assert(!r.text.includes("雪色外套222"))
 await tab('记忆').click();await outer().click();await db("核对后记住").click()
 await b("确认保存").click();await dialog.waitFor({state:'hidden'})
 assert.equal(await memory.locator("article").count(),1)
 await page.reload({timeout:45000});await start();await tab("记忆").click()
 await memory.locator('article').getByText(/雪色外套222/).waitFor()
 await outer().click();await db("查原话").click()
 await dialog.getByLabel("搜索对话摘录").fill("雪色外套222")
 await db("回到原对话").click();await pane.getByText(/雪色外套222/).first().waitFor()
 await page.goto(home,{timeout:45000});await b("新建画布").click();await start()
 await tab("记忆").click();assert((await outer().innerText()).includes("0 段进度"));assert.equal(await memory.locator("article").count(),0)
 console.log("PASS visible relay, cross-thread recall, latest change, exclusion, manual draft, no leakage, reload, evidence and isolation")
}catch(e){await show();await page.screenshot({path:"history-fail.png"});throw e}finally{await browser.close()}
