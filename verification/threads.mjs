import {browser,page,show} from './base.mjs'
import assert from 'node:assert/strict'

const b=name=>page.getByRole('button',{name,exact:true}).first(), pane=page.locator('aside:has([aria-label="聊天内容"])')
const wait=ms=>page.waitForTimeout(ms),area=page.getByLabel('聊天内容')
const enter=async t=>{await area.fill(t);await area.press("Enter")}
const select=page.getByLabel('切换对话',{exact:true})
const answer=label=>pane.getByText(label,{exact:true}).last().waitFor()
await page.addInitScript(()=>{
 window.mock={sent:[],cancelled:[],finish:[]}
 const pending={}
 window.webkit={messageHandlers:{canvasSubscriptions:{postMessage:async r=>{
  if(r.op==='catalog')return {plan:'pro',models:[{id:r.provider+'-test',label:'DEMO',primary:true,vision:true}],windows:[]}
  if(r.op==='desktops')return ['claude']
  if(r.op==='cancel'){mock.cancelled.push(r.id);pending[r.id]?.();return true}
  if(r.op==='run'){
   const i=mock.sent.length;
   mock.sent.push({text:r.text,id:r.id})
   await new Promise((res,rej)=>{pending[r.id]=()=>rej(Error("已停止"));mock.finish.push(res)})
   return {model:r.model,text:"回复编号"+i}
  }
 }}}}
})
try{
 await page.reload({timeout:30000});await b('新建画布').click();await b('Agent').click()
 await pane.getByLabel('Agent 订阅模型').waitFor()
 const until=n=>page.waitForFunction(n=>window.mock.sent.length>=n,n)
 const finish=n=>page.evaluate(i=>window.mock.finish[i](),n)
 await enter('项目甲写剧本');await until(1);const one=await select.inputValue()
 await area.fill('甲草稿')
 await b("新对话").click();await wait(220)
 assert.equal(await area.inputValue(),'')
 await enter('项目乙写角色');await until(2);const two=await select.inputValue()
 await answer("2 个对话处理中");assert.notEqual(one,two)
 await select.selectOption(one);await wait(230);assert.equal(await area.inputValue(),"甲草稿")
 assert(!(await pane.innerText()).includes("回复编号"))
 await pane.screenshot({path:"threads.png"})
 await finish(1);await answer("1 个对话处理中")
 assert(!(await pane.innerText()).includes("回复编号1"))
 await select.selectOption(two);await answer("回复编号1")
 await finish(0);await wait(250)
 assert(!(await pane.innerText()).includes("回复编号0"))
 await select.selectOption(one);await answer("回复编号0")
 await enter("项目甲校对");await until(3)
 await select.selectOption(two);await enter("项目乙校对");await until(4)
 await b('停止回复').click();await answer("1 个对话处理中")
 await select.selectOption(one);await finish(2);await answer("回复编号2")
 const r=await page.evaluate(()=>({sent:mock.sent,cancelled:mock.cancelled}))
 assert.deepEqual(r.cancelled,[r.sent[3].id]);assert.equal(r.sent.length,4)
 assert(!r.sent[2].text.includes('项目乙')&&!r.sent[3].text.includes('项目甲'))
 assert(r.sent[2].text.includes('项目甲写剧本')&&r.sent[3].text.includes('项目乙写角色'))
 console.log('PASS parallel chats, reverse completion, stop only B, draft restoration and history isolation')
}catch(e){await show();console.log((await pane.innerText()).slice(0,410));throw e}finally{await browser.close()}
