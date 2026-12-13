import { _electron } from 'playwright'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
const testHome=fs.mkdtempSync(path.join(os.tmpdir(),'CGER 连接测试-'))
const file=path.join(testHome,'config.toml')
const original='# keep\r\n[mcp_servers.preserved]\r\ncommand = "test"\r\n'
fs.writeFileSync(file,original)
const app=await _electron.launch({executablePath:process.env.CGER_TEST_APP,args:[],timeout:60000,env:{...process.env,CODEX_HOME:testHome}})
try {
 const p=await app.firstWindow()
 p.setDefaultTimeout(30000)
 p.on('pageerror',e=>console.error('renderer',e.message.slice(0,140)))
 console.log('Launched desktop',await p.title())
 const b=name=>p.getByRole('button',{name,exact:true}).first()
 const endpoint='https://api.github.com/repos/cgerjimmy-design/cger-canvas/releases/latest'
 const name='CGER-Canvas-Windows-Setup.exe'
 const link='https://github.com/cgerjimmy-design/cger-canvas/releases/download/v100.0.0/'+name
 await p.route(endpoint,r=>r.fulfill({headers:{'access-control-allow-origin':'*'},json:{
   tag_name:'v100.0.0',draft:false,prerelease:false,assets:[{name,state:'uploaded',size:100,browser_download_url:link}]
 }}))
 await p.reload({timeout:60000})
 await p.getByText("新版本 v100.0.0",{exact:true}).first().click()
 assert.equal(await p.getByRole('link',{name:'下载 Windows 版'}).getAttribute('href'),link)
 await p.keyboard.press('Escape')
 await p.getByRole('dialog').waitFor({state:'hidden'})
 console.log('PASS installed Windows release notification and installer link')
 // Only the native approval is supplied by this test. All writes go to a temporary CODEX_HOME.
 await app.evaluate(({dialog})=>{
   globalThis.approvals=[]
   dialog.showMessageBox=async (_win,options)=>{
     globalThis.approvals.push(options.message)
     return {response:options.message==="连接 Codex？"?0:1}
   }
 })
 await b('MCP').click()
 await p.getByText("画布已就绪",{exact:true}).first().waitFor()
 await b('一键安装').click()
 await p.getByText(/配置已写入并回读。.*自检通过/).first().waitFor({timeout:65000})
 const content=fs.readFileSync(file,'utf8')
 assert(content.startsWith(original))
 assert(content.includes('[mcp_servers.cger_canvas]'))
 const backup=fs.readdirSync(testHome).find(x=>x.endsWith('.bak'))
 assert.equal(fs.readFileSync(path.join(testHome,backup),'utf8'),original)
 await b('一键安装').click()
 await p.getByText(/已核对现有配置。.*自检通过/).first().waitFor({timeout:65000})
 assert.equal(fs.readFileSync(file,'utf8'),content)
 const conflict=content.replace('cger-canvas-mcp.cjs','unrelated.cjs')
 fs.writeFileSync(file,conflict)
 await b('一键安装').click()
 await p.getByText(/已有同名 cger_canvas/).first().waitFor()
 assert.equal(fs.readFileSync(file,'utf8'),conflict)
 assert.deepEqual(await app.evaluate(()=>globalThis.approvals),Array(3).fill("连接 Codex？"))
 console.log('PASS Windows installed MCP Codex button, real config, backup, handshake, capabilities, CRLF retry and conflict')
 await p.keyboard.press('Escape')
 await p.getByRole('dialog').waitFor({state:'hidden'})
 await b("对象存储").click()
 await b("一键配置跨域").waitFor()
 assert.equal(await p.evaluate(async()=>{
   const bridge=window.webkit?.messageHandlers?.canvasBucket
   if(!bridge)return false
   try{await bridge.postMessage({op:"send",method:"GET",url:"https://invalid.example/x",id:crypto.randomUUID(),headers:{}})}
   catch(e){return String(e).includes("存储请求未完成")}
   return false
 }),true)
 console.log("PASS Windows storage bridge rejected unrelated host")
 await b("阿里云 OSS").click()
 await p.locator("#oss-sts").waitFor()
 await p.keyboard.press("Escape")
 await b("新建画布").click()
 await b("Agent").click()
 console.log('PASS Windows OSS and canvas navigation')
 const provider=p.locator('aside:has([aria-label="聊天内容"])').getByLabel("官方客户端",{exact:true})
 await provider.selectOption("codex")
 await b("检测并安装缺失组件").waitFor()
 await b("检测并安装缺失组件").click()
 await p.getByText(/已取消，未发送任务/).first().waitFor()
 assert.equal(await app.evaluate(()=>globalThis.approvals.at(-1)),'安装 OpenAI Codex CLI？')
 console.log('PASS Windows absent official CLI prompts for permission, cancelled without installing')
 await provider.selectOption("doubao")
 await b("复制接单指令并打开豆包").waitFor()
 console.log('PASS Windows Doubao instructions')
 await provider.selectOption("minimax")
 await p.getByText(/登录|Token Plan/).first().waitFor()
 const tab=name=>p.getByRole('tab',{name,exact:true})
 await tab('记忆').click()
 await p.locator('[data-project-memory]').waitFor()
 await tab('聊天').click()
 const area=p.getByLabel("聊天内容")
 await area.fill("记住：林夏·服装：深色短外套")
 await area.press("Enter")
 await b("预览本轮记忆").waitFor()
 await area.fill("林夏穿什么")
 await b("预览本轮记忆").click()
 assert(await p.getByRole("checkbox",{name:"林夏·服装"}).isChecked())
 await p.keyboard.press("Escape")
 console.log("PASS installed Windows project memory, offline command and preview")
 assert.equal(await p.evaluate(()=>typeof window.require),'undefined')
 console.log("PASS installed Windows app, active IPC after hash navigation, OSS, offline providers, renderer isolation")
}finally{await app.close();fs.rmSync(testHome,{recursive:true,force:true})}
