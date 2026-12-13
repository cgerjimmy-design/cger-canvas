import {browser,page} from './base.mjs'
import assert from 'node:assert/strict'
const b=name=>page.getByRole('button',{name,exact:true}).first(), pane=page.locator('aside:has([aria-label="聊天内容"])')
const wait=ms=>page.waitForTimeout(ms),area=page.getByLabel('聊天内容')
const enter=async t=>{await area.fill(t);await area.press("Enter")}
const read=()=>page.evaluate(()=>window.mock)
const mode=label=>pane.getByRole("radiogroup",{name:"协作方式"}).getByText(label,{exact:true}).click()
const answer=label=>pane.getByText(label,{exact:true}).last().waitFor()
await page.addInitScript(()=>{
 window.mock={sent:[],opened:[],cancelled:[],clip:"",delay:290,failed:false}
 Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async text=>{window.mock.clip=text}}})
 const pending={}
 window.webkit={messageHandlers:{canvasSubscriptions:{postMessage:async r=>{
  if(r.op==='catalog')return {plan:'pro',models:[{id:r.provider+'-test',label:'DEMO',primary:true,vision:true}],windows:[]}
  if(r.op==='desktops')return ['claude']
  if(r.op==='open'){mock.opened.push(r.provider);return true}
  if(r.op==='cancel'){mock.cancelled.push(r.id);pending[r.id]?.();return true}
  if(r.op==='run'){
   const col=r.text.match(/【(?:红白对抗|蜂群) · (\S+?)】/)?.[1]||'常规', v={provider:r.provider,model:r.model,text:r.text,start:performance.now(),role:col}
   mock.sent.push(v)
   await new Promise((res,rej)=>{pending[r.id]=()=>rej(Error("已停止"));setTimeout(res,mock.delay)})
   v.end=performance.now()
   if(mock.failed&&col==='红方质询')throw Error("模拟额度不足")
   return {model:r.model,text:"观点_"+col}
  }
 }}}}
})
page.on('dialog',d=>d.accept())
try{
 await page.reload({timeout:30000});await b('新建画布').click();await b('Agent').click()
 await pane.getByLabel('Agent 订阅模型').waitFor()
 assert(await pane.getByRole('radio',{name:'单次'}).isChecked())
 await mode('蜂群');assert((await pane.innerText()).includes('4 次调用'))
 await enter('写第三集的收尾');await answer("观点_汇总");await wait(230)
 let s=(await read()).sent
 assert.deepEqual(s.map(v=>v.role),['方案设计','独立创意','执行核验','汇总'])
 assert(Math.max(...s.slice(0,3).map(v=>v.start))<Math.min(...s.slice(0,3).map(v=>v.end)))
 assert(s[3].start>=Math.max(...s.slice(0,3).map(v=>v.end)))
 assert(s.every(v=>v.text.includes('写第三集的收尾')&&v.text.split('【ZY Studio 影视工作流】').length===2))
 assert(s.slice(0,3).every(v=>!v.text.includes('观点_')&&s[3].text.includes("观点_"+v.role)))
 console.log("PASS real parallel fan-out then synthesis, isolated roles, same workflow and task")
 const card=pane.locator("[data-agent-reviews]").first()
 await card.locator("summary").click();await card.getByText("观点_方案设计",{exact:true}).waitFor()
 await pane.screenshot({path:'swarm.png'});await card.locator("summary").click()
 await pane.getByLabel('官方客户端',{exact:true}).selectOption('antigravity');await wait(380)
 await mode('红白对抗');assert((await pane.innerText()).includes('3 次调用'))
 await enter('重写第一场');await answer("观点_裁决");await wait(240)
 s=(await read()).sent.slice(4)
 assert.deepEqual(s.map(v=>v.role),['白方提案','红方质询','裁决'])
 assert(s.every(v=>v.provider==='antigravity'&&v.text.includes("重写第一场")&&!v.text.includes("写第三集")))
 assert(s[1].start>=s[0].end &&s[2].start>=s[1].end)
 assert(s[1].text.includes("观点_白方提案")&&s[2].text.includes("观点_红方质询")&&s[2].text.includes("观点_白方提案"))
 console.log("PASS white proposal -> red challenge -> judge, no cross-provider leakage")
 await pane.locator("[data-agent-reviews]").last().locator('summary').click();await pane.screenshot({path:'debate.png'})
 await mode('单次');await enter("继续");await answer("观点_常规")
 const solo=(await read()).sent.at(-1).text
 assert(solo.includes("观点_裁决")&&!solo.includes("观点_红方质询")&&!solo.includes("观点_白方提案"))
 console.log("PASS solo next turn receives final answer only")
 await page.evaluate(()=>window.mock.failed=true);await mode('红白对抗');await enter("评议失败测试")
 await pane.getByText(/没有发起最终执行/).waitFor();await wait(250);assert.equal((await read()).sent.length,10)
 console.log("PASS failed challenge stops execution without retry")
 await page.evaluate(()=>{mock.failed=false;mock.delay=5000})
 await mode('蜂群');await enter("停止测试");await page.waitForFunction(()=>mock.sent.length===13)
 await b("停止回复").click()
 await pane.getByText(/已停止本次回复/).waitFor();await wait(250)
 let state=await read()
 assert.equal(state.sent.length,13);assert.equal(state.cancelled.length,3)
 console.log("PASS cancel all three workers, no synthesis")
 await pane.getByText("桌面转交",{exact:true}).click()
 await pane.getByLabel('桌面客户端',{exact:true}).selectOption('claude');await wait(250);await enter('一段任务')
 await page.waitForFunction(()=>mock.clip.length>0)
 state=await read();assert(state.clip.includes("蜂群 · 桌面转交")&&state.clip.includes("执行核验"));assert.equal(state.sent.length,13)
 console.log("PASS desktop role prompt, clipboard only")
 await page.reload({timeout:30000});await b('Agent').click();await wait(550)
 await pane.getByRole('tab',{name:'历史'}).click();await pane.getByText('写第三集的收尾',{exact:true}).first().click();await wait(300)
 assert.equal(await pane.locator("[data-agent-reviews]").count(),4)
 assert(await pane.getByRole('radio',{name:'单次'}).isChecked())
 assert((await pane.locator("[data-agent-reviews]").first().textContent()).includes("观点_执行核验"))
 console.log("PASS persisted collapsible opinions, reload defaults to single call")
}catch(e){console.log(e.stack.slice(0,580),(await pane.innerText({timeout:500}).catch(()=>'' )).slice(-300),(await read()).sent.map(v=>v.role));await pane.screenshot({path:'failmulti.png'});process.exitCode=1}
finally{await browser.close()}
