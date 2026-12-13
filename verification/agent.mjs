import {browser,page} from './base.mjs'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
const b=name=>page.getByRole('button',{name,exact:true}).first()
const pane=page.locator('aside:has([aria-label="聊天内容"])')
const tab=name=>pane.getByRole('tab',{name,exact:true})
const wait=ms=>page.waitForTimeout(ms),area=page.getByLabel('聊天内容'),select=page.locator('#studio-section'),box=pane.locator('[data-studio-workflow] textarea')
const test='TEST_RULE_LOCAL_203',extra='PRIVATE_NOTE_42'
const seed='【ZY Studio 影视工作流】'
const cnt=(s,needle=seed)=>s.split(needle).length-1
const enter=async t=>{await area.fill(t);await area.press("Enter")}
const read=()=>page.evaluate(()=>window.mock.sent)
const chat=async text=>{
 const number=(await read()).length
 await enter(text)
 await page.waitForFunction(n=>window.mock.sent.length>n,number,{timeout:3500})
 await wait(330)
 return (await read()).at(-1)
}
const save=async()=>{await b('保存修改').click();await pane.getByText(/已保存，从下一条消息/).waitFor()}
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
try{
 await page.reload({timeout:30000});await b('新建画布').click();await b('Agent').click()
 await pane.getByLabel('Agent 订阅模型').waitFor()
 await area.fill('保留用户草稿')
 await tab("工作流").click();await wait(470)
 assert.equal(await select.locator('option').count(),14)
 assert.equal(await pane.getByRole('switch').getAttribute('aria-checked'),'true')
 await pane.screenshot({path:'flow.png'})
 await select.selectOption('5')
 assert((await box.inputValue()).includes('被')||(await box.inputValue()).includes('试排两版'))
 await box.fill(test)
 await tab('聊天').click()
 assert.equal(await area.inputValue(),'保留用户草稿')
 let r=await chat('帮我设计一个电影转折')
 assert.equal(cnt(r.text),1);assert(!r.text.includes(test));assert.equal(r.provider,'codex')
 assert(r.text.includes('试排两版')&&r.text.includes('同物多名')&&r.text.includes('MiniMax H3'))
 assert(!(await pane.innerText()).includes('抽离与重组'))
 console.log('PASS enabled on first load, 11 stages, no prompt in transcript, unsaved edits and chat drafts isolated')
 await tab('工作流').click();assert.equal(await select.inputValue(),'5');assert.equal(await box.inputValue(),test)
 await select.selectOption('13');await box.fill(extra);await save()
 await tab('聊天').click()
 r=await chat('继续这一场')
 assert(cnt(r.text)===1&&cnt(r.text,test)===1&&cnt(r.text,extra)===1&&!r.text.includes('试排两版'))
 await pane.getByLabel('官方客户端',{exact:true}).selectOption('antigravity')
 await wait(480);r=await chat('新任务')
 assert.equal(r.provider,'antigravity');assert(cnt(r.text)===1&&cnt(r.text,test)===1)
 console.log("PASS Codex and Antigravity payloads exactly once, custom stage, additional preference")
 await page.reload({timeout:30000});await b('Agent').click();await tab('工作流').click();await select.selectOption('13')
 assert.equal(await box.inputValue(),extra)
 await select.selectOption('5');assert.equal(await box.inputValue(),test);await b('恢复本项').click()
 assert((await box.inputValue()).includes('试排两版'));await save()
 await tab('聊天').click();await pane.getByText("桌面转交",{exact:true}).click()
 await pane.getByLabel('桌面客户端',{exact:true}).selectOption('claude');await wait(230);await enter('帮我写这场戏')
 await page.waitForFunction(()=>window.mock.copied.length>0,null,{timeout:2200})
 const got=await page.evaluate(()=>window.mock)
 assert.equal(cnt(got.copied),1);assert(got.copied.startsWith('帮我写这场戏')&&got.copied.includes(extra)&&!got.copied.includes(test))
 assert.deepEqual(got.opens,['claude'])
 console.log('PASS reload, per-section reset, desktop transfer with current preferences, no actual communication')
 await tab('工作流').click();await pane.getByRole('switch').click();await save()
 await tab('聊天').click();await enter('复制原文');await wait(320);assert.equal(await page.evaluate(()=>window.mock.copied),'复制原文')
 await page.reload({timeout:30000});await b('Agent').click();await tab('工作流').click();assert.equal(await pane.getByRole('switch').getAttribute('aria-checked'),'false')
 await tab('聊天').click();r=await chat('只发这一句');assert(!r.text.includes(seed)&&!r.text.includes(extra))
 await tab('工作流').click();await b('恢复默认').click();await b('撤销修改').click()
 assert.equal(await pane.getByRole('switch').getAttribute('aria-checked'),'false')
 await b('恢复默认').click();await save();await tab('聊天').click();r=await chat('恢复之后')
 assert(cnt(r.text)===1&&!r.text.includes(extra)&&!r.text.includes(test))
 console.log('PASS off persisted through reload, undo and full restore, no prior instructions in history')
 await tab('工作流').click();await select.selectOption('9')
 const rect=await b("调整右侧面板宽度").boundingBox()
 await page.mouse.move(rect.x+rect.width/2,rect.y+60);await page.mouse.down();await page.mouse.move(rect.x+125,rect.y+60,{steps:12});await page.mouse.up()
 await wait(380)
 await pane.screenshot({path:'narrow.png'})
 const shapes=await pane.evaluate(el=>({w:el.clientWidth,t:el.querySelector('[role=tablist]').clientWidth,s:el.querySelector('[role=tablist]').scrollWidth,overflow:el.querySelector('[data-studio-workflow]').scrollWidth-el.clientWidth}))
 console.log('layout',shapes)
 assert(shapes.s<=shapes.t+2&&shapes.overflow<=1)
 console.log('PASS narrow layout')
}catch(e){console.log(e.stack.slice(0,560),(await pane.innerText({timeout:600}).catch(()=>'' )).slice(-270));await page.screenshot({path:'fail.png'});process.exitCode=1}
finally{await browser.close()}
