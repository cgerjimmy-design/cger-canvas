import {browser,page} from './base.mjs'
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
 await page.waitForFunction(n=>window.mock.sent.length>n,number,{timeout:3500})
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
  if(r.op==='run'){window.mock.sent.push(r);return {model:r.model,text:'ACK'+window.mock.sent.length}}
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
page.setDefaultTimeout(10000)
try{
 await page.reload({timeout:35000});await b('新建画布').click();await start()
 const first=page.url(), home=first.split('#')[0]
 await remember('林夏·服装：藏蓝色风衣A100')
 await remember('林夏·服装：米色针织裙B207')
 await remember('林夏·服装：米色针织裙B207')
 await remember('林夏·声线：清亮柔和C308')
 await remember('顾平·服装：白色衬衫D400')
 await enter('记住：站点密钥：sk-deadbeef1234567890')
 await page.getByText(/疑似包含密钥/).first().waitFor();assert.equal((await read()).length,0)
 await area.fill("原草稿")
 await tab('记忆').click()
 assert.equal(await memory.locator('article').count(),3)
 await memory.locator('summary').click()
 assert((await memory.innerText()).includes('A100'))
 await pane.screenshot({path:'memory.png'})
 await tab("聊天").click()
 assert.equal(await area.inputValue(),"原草稿")
 await preview("林夏穿什么")
 assert.equal(await dialog.getByRole('checkbox',{checked:true}).count(),1)
 assert(await dialog.getByRole('checkbox',{name:newTitle}).isChecked())
 await dialog.screenshot({path:"preview.png"})
 await b("确认引用 · 1").click()
 let r=await chat("林夏穿什么")
 assert(r.text.includes('B207')&&!/A100|C308|D400/.test(r.text))
 assert(!(await pane.innerText()).includes('B207'))
 console.log('PASS explicit memory, credential rejection, duplicate, draft, correction, preview and request isolation')
 await area.fill("林夏穿什么");await b("本轮不用").click()
 r=await chat("林夏穿什么");assert(!r.text.includes("B207"))
 await b('新对话').click();await wait(150)
 r=await chat('林夏的配音');assert(r.text.includes('C308')&&!r.text.includes('B207'))
 await radio('生图').click()
 await area.fill('林夏穿什么')
 await b('带入项目记忆').click();assert.equal(await dialog.getByRole('checkbox',{checked:true}).count(),0)
 await dialog.getByRole('checkbox',{name:newTitle}).check()
 await b('带入提示词 · 1').click()
 assert((await area.inputValue()).includes('B207')&&(await area.inputValue()).includes('林夏穿什么'))
 await area.fill("");await radio('对话').click()
 console.log('PASS opt-out, new thread, explicit-only image reference insertion')
 await tab('记忆').click();await memory.locator('summary').click()
 await b('恢复此版').click();await b('确认保存').click();await dialog.waitFor({state:'hidden'})
 await tab('聊天').click();r=await chat('林夏穿什么')
 assert(r.text.includes('A100')&&!r.text.includes('B207'))
 await enter("查记忆 顾平")
 await memory.waitFor();assert.equal(await memory.locator('article').count(),1)
 await b("清空搜索").click()
 await memory.getByRole('checkbox').click();await memory.getByRole('checkbox',{checked:false}).waitFor()
 await tab('聊天').click()
 r=await chat('林夏穿什么');assert(!r.text.includes('A100'))
 await tab('记忆').click();await memory.getByRole('checkbox').click();await memory.getByRole('checkbox',{checked:true}).waitFor()
 await tab("聊天").click()
 await radio("蜂群").click();await chat('林夏穿什么');await wait(350)
 const group=(await read()).slice(-4)
 assert(group.every(v=>v.text.split('A100').length===2))
 await radio("单次").click()
 console.log('PASS version restore, search, persistent switch and swarm')
 await page.reload({timeout:35000});await start()
 r=await chat("林夏穿什么")
 assert(r.text.includes("A100")&&!r.text.includes("B207"))
 await chat("定稿要求用玻璃杯E500")
 await tab("记忆").click();await b("从当前对话和选中节点提取").click()
 await memory.getByText(/玻璃杯E500/).first().click();await b('确认保存').click();await dialog.waitFor({state:'hidden'})
 assert.equal(await memory.locator('article').count(),4)
 await tab("聊天").click();await enter("忘记 林夏·服装");await waitEmpty()
 r=await chat("林夏穿什么");assert(!/A100|B207|D400/.test(r.text))
 console.log('PASS reload, proposal confirmation, forgetting current and superseded versions')
 await page.goto(home+'#/',{timeout:35000});await b("新建画布").click();await start()
 assert.notEqual(first,page.url())
 await tab('记忆').click();assert.equal(await memory.locator('article').count(),0)
 await tab('聊天').click()
 r=await chat('林夏的配音');assert(!/A100|B207|C308|D400|E500/.test(r.text))
 console.log('PASS second project no rows or prompt leakage')
 const beforeRemember=(await read()).length
 const names=Array.from({length:40},(_,i)=>'cast'+String(i).padStart(3,'0'))
 const values=names.map((name,i)=>'衣料'+String(i).padStart(3,'0')+'深灰亚麻'.repeat(30)+'收边')
 for(const [i,name] of names.entries())await remember(name+'·服装：'+values[i])
 assert.equal((await read()).length,beforeRemember)
 const q=names.join('、')+'的服装'
 await preview(q)
 await b('确认引用 · 40').waitFor()
 await dialog.getByRole('button',{name:/显示更多记忆/}).waitFor()
 await dialog.getByRole('checkbox').nth(31).scrollIntoViewIfNeeded()
 await dialog.getByRole('checkbox').nth(31).hover()
 await page.mouse.wheel(0,1150)
 await dialog.getByRole('checkbox').nth(39).waitFor()
 assert.equal(await dialog.getByRole('checkbox',{checked:true}).count(),40)
 for (const i of [0,39]) await dialog.getByRole('checkbox',{name:names[i]+'·服装'}).uncheck()
 await b('确认引用 · 38').click()
 const sent=(await chat(q)).text
 for(const [i,v] of values.entries())assert.equal(sent.includes(v),i!==0&&i!==39)
 console.log('PASS 40 recommended, every checkbox visible by scrolling, 2 deselected, 38 complete references totaling',values.slice(1,-1).join('').length,'text chars sent to verified offline mock only')
}catch(e){console.log('UI',(await pane.innerText().catch(()=>"")).slice(-350));throw e}
finally{await browser.close()}
