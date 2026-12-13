import {page,browser} from './base.mjs'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {pathToFileURL} from 'node:url'
const host='https://cgerjimmy-design.github.io/cger-canvas/'
const viewer=readFileSync('../packages/workbench/src/lib/canvas/share-viewer.html','utf8')
const btn=name=>page.getByRole('button',{name,exact:true}).first(),dlg=page.getByRole('dialog').last()
const bucket=new Map()
const domain='https://cger-demo-1250000000.cos.ap-guangzhou.myqcloud.com/'
const storeRoute=async r=>{
 const req=r.request(),url=new URL(req.url()),path=url.pathname
 const headers={'access-control-allow-origin':'*','access-control-allow-methods':'GET, PUT, OPTIONS','access-control-allow-headers':'*','content-type':'text/plain'}
 if(req.method()==='PUT'){
    assert(req.headers().authorization||url.searchParams.has('x-oss-signature'))
    const data=req.postDataBuffer();assert(data?.length>28);bucket.set(path,data)
    return r.fulfill({status:200,body:'',headers})
 }
 if(req.method()==='GET' && bucket.has(path))return r.fulfill({status:200,body:bucket.get(path),headers})
 return r.fulfill({status:404,headers})
}
const remote='https://film-fixture.oss-cn-hangzhou.aliyuncs.com/'
const shot=async (target,name)=>{if(process.env.SHARE_SHOTS)await target.screenshot({path:name+'.png'})}
page.setDefaultTimeout(30000)
try{
 await page.route(domain+'**',storeRoute);await page.route(remote+'**',storeRoute)
 await page.addInitScript(()=>Object.defineProperty(navigator,'clipboard',{value:{writeText:async value=>window.shareClipboard=value}}))
 await btn('对象存储').click()
 const field=k=>page.locator('#object-storage-'+k)
 await field("bucket").waitFor()
 for(const [k,v]of Object.entries({region:'ap-guangzhou',bucket:'cger-demo-1250000000',prefix:'fixtures',accessKeyId:'TEST_ID',secretAccessKey:'TEST_SECRET',expiresSeconds:'7200'}))await field(k).fill(v)
 await btn('填入腾讯云 COS 地址').click()
 await page.keyboard.press("Escape");await dlg.waitFor({state:'hidden'})
 await btn('新建画布').click();await btn('分享画布').waitFor()
 await page.waitForFunction(async()=>{const db=await new Promise(resolve=>{const r=indexedDB.open('infinite-canvas-v1');r.onsuccess=()=>resolve(r.result)});const keys=await new Promise(resolve=>{const r=db.transaction('projects_v1').objectStore('projects_v1').getAllKeys();r.onsuccess=()=>resolve(r.result)});db.close();return keys.length===1})
 await page.evaluate(async()=>{
   const canvas=document.createElement('canvas');canvas.width=480;canvas.height=270
   const ctx=canvas.getContext('2d'),g=ctx.createLinearGradient(0,0,0,270);g.addColorStop(0,'#102539');g.addColorStop(1,'#e7997d')
   const draw=()=>{ctx.fillStyle=g;ctx.fillRect(0,0,480,270);ctx.fillStyle='#ffdd9e';ctx.beginPath();ctx.arc(315,138,49,0,Math.PI*2);ctx.fill()
    ctx.fillStyle='#203442';ctx.fillRect(0,182,480,88);ctx.fillStyle='#f6bb87';for(let i=0;i<12;i++)ctx.fillRect(275+3*i,188+6*i,75-i*5,1.7)}
   draw()
   const image=await new Promise(r=>canvas.toBlob(r,'image/png'))
   const stream=canvas.captureStream(10),rec=new MediaRecorder(stream,{mimeType:'video/webm'}),clips=[]
   rec.ondataavailable=e=>clips.push(e.data); const ready=new Promise(r=>rec.onstop=r);rec.start()
   for(let i=0;i<5;i++){draw();ctx.fillStyle='#f6bb87';ctx.fillRect(i*10,215,65,2);await new Promise(r=>setTimeout(r,120))}
   rec.stop();await ready;stream.getTracks().forEach(t=>t.stop())
   const video=new Blob(clips,{type:'video/webm'})
   const audio=new Blob([Uint8Array.from(atob("UklGRiYAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQIAAACAgA=="),c=>c.charCodeAt(0))],{type:'audio/wav'})
   const get=r=>new Promise((yes,no)=>{r.onsuccess=()=>yes(r.result);r.onerror=()=>no(r.error)})
   const db=await get(indexedDB.open('infinite-canvas-v1'))
   const tx=db.transaction(['projects_v1','image_files','media_files'],'readwrite')
   const table=tx.objectStore('projects_v1'),[project]=await get(table.getAll())
   tx.objectStore('image_files').put(image,'image:fixture');tx.objectStore('media_files').put(video,'file:clip');tx.objectStore('media_files').put(audio,'file:sound')
   const node=(id,type,title,x,y,metadata)=>({id,type,title,width:320,height:212,position:{x,y},metadata})
   project.title='落日 · 制作过程'
   project.nodes=[
    node('end','video','海面余晖',820,140,{storageKey:'file:clip',seconds:'6',model:'private-channel::demo-film',prompt:'PROMPT_ONLY',composerContent:'UNSENT_DRAFT',references:[{kind:'image',storageKey:'image:fixture'}],privateValue:'NEVER_EXPOSE'}),
    node('first','text','故事起点',20,10,{content:'夕阳最后一点光落在海面。',composerContent:'DRAFT_ONLY'}),
    node('still','image','场景参考',420,10,{storageKey:'image:fixture',prompt:'远处海面，落日余晖。',quality:'HD'}),
    node('sound','audio','海风',420,310,{storageKey:'file:sound'}),
    node('unused','text','备选段落',20,310,{content:'这段尚未采用。\n密码：DO_NOT_REVEAL\n</script><script>window.leaked=1</script>'})
   ]
   project.connections=[['first','still'],['still','end'],['sound','end']].map(([fromNodeId,toNodeId],i)=>({id:'wire'+i,fromNodeId,toNodeId}))
   table.put(project,project.id);await new Promise((yes,no)=>{tx.oncomplete=yes;tx.onerror=no});db.close()
 })
 await page.reload({timeout:45000,waitUntil:'domcontentloaded'});await btn('分享画布').click()
 await shot(dlg,'settings')
 const save=async name=>{
    const download=page.waitForEvent('download',{timeout:12000})
    await btn('保存离线文件').click()
    await (await download).saveAs(name)
    const copy=readFileSync(name,'utf8')
    assert(!/NEVER_EXPOSE|TEST_SECRET|DO_NOT_REVEAL|private-channel|file:sound|image:fixture|UNSENT_DRAFT/.test(copy))
    return copy
 }
 await btn('预览').click()
 const frame=page.frameLocator('iframe[title="画布分享预览"]')
 await frame.locator('#detail .entry').first().waitFor()
 assert.equal(await frame.locator('.card').count(),5);assert.equal(await frame.locator('#wires path').count(),3)
 await frame.locator('img[alt="画布图片"]').first().waitFor({timeout:30000}).catch(async e=>{console.log('frame',await frame.locator('body').innerText());await shot(dlg,'missing');throw e})
 await frame.locator("#zoom").filter({hasText:/^[1-9]\d*%/}).waitFor()
 await shot(dlg,'preview')
 await btn('返回分享设置').click()
 const offline=await save('shared.html')
 assert(!/PROMPT_ONLY|demo-film|DRAFT_ONLY/.test(offline));assert.equal(bucket.size,0)
 console.log('PASS local preview, HTML, default prompt and parameter exclusions, no uploads')
 const recipient=async(url,mode)=>{
    const c=await browser.newContext({viewport:{width:1090,height:720}}),other=await c.newPage(),errors=[]
    other.setDefaultTimeout(25000);other.on('pageerror',e=>errors.push(e.message))
    await c.route('**/*',r=>{
        const u=r.request().url()
        if(u.startsWith('file:'))return r.continue()
        if(mode==='offline')throw Error('offline network request')
        if(u===host)return r.fulfill({body:viewer,contentType:'text/html'})
        if(u.startsWith(domain)||u.startsWith(remote))return storeRoute(r)
        return r.abort()
    })
    await other.goto(url)
    if(mode==='broken'){await other.getByText("无法打开这份画布").waitFor();await c.close();return}
    await other.locator('#detail .entry').first().waitFor()
    const entries=await other.locator('#detail .entry').allTextContents();assert.equal(entries.length,5)
    assert(entries.findIndex(t=>t.includes('故事起点'))<entries.findIndex(t=>t.includes('场景参考')))
    assert(entries.at(-1).includes('海面余晖'))
    assert.equal(await other.evaluate(()=>window.leaked),undefined)
    await other.waitForFunction(()=>document.querySelector('img[alt="画布图片"]')?.naturalWidth===480)
    await shot(other,'overall')
    await other.locator('#next').click()
    assert((await other.locator('#detail').innerText()).includes('夕阳最后一点光'))
    await other.locator('#all').click(); await other.locator('.entry').filter({hasText:"海风"}).click()
    await other.waitForFunction(()=>document.querySelector('#detail audio')?.readyState>=1)
    await other.locator('#all').click();await other.locator('.entry').filter({hasText:'海面余晖'}).click()
    await other.waitForFunction(()=>document.querySelector('#detail video')?.videoWidth===480)
    await other.locator('#detail video').evaluate(v=>v.play());await other.waitForFunction(()=>document.querySelector('#detail video').currentTime>0)
    await shot(other,'view')
    await other.setViewportSize({width:390,height:810})
    await shot(other,'mobile')
    assert(await other.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
    assert.deepEqual(errors,[])
    await c.close()
 }
 await recipient(pathToFileURL(process.cwd()+'/shared.html').href,'offline')
 console.log('PASS new offline browser, dependencies, active media, responsive viewer, safe text')
 await btn('生成并复制链接').click()
 await page.getByLabel("只读链接").waitFor()
 const link=await page.getByLabel('只读链接').inputValue()
 assert(link.startsWith(host+'#v1.'));assert.equal(await page.evaluate(()=>window.shareClipboard),link)
 assert.equal(bucket.size,4)
 assert(![...bucket.values()].some(data=>data.includes('PROMPT_ONLY')||data.includes('海面余晖')||data.includes('TEST_SECRET')))
 await recipient(link,'encrypted')
 const manifest=[...bucket.keys()].at(-1);bucket.get(manifest)[13]^=1;await recipient(link,'broken')
 console.log('PASS signed COS request, encrypted browser link, tamper rejection, zero live transfers')
 await dlg.getByLabel('公开提示词').check();assert.equal(await page.getByLabel('只读链接').count(),0)
 await dlg.getByLabel('公开生成参数').check();await dlg.getByLabel('包含文本正文').uncheck()
 const withDetails=await save('with-details.html')
 assert(withDetails.includes('PROMPT_ONLY')&&withDetails.includes('demo-film')&&!withDetails.includes('夕阳最后一点光'))
 console.log('PASS opt-in prompts, model disclosure, hidden node text')
 await page.keyboard.press('Escape');await dlg.waitFor({state:"hidden"})
 await page.locator('[data-node-id="end"]').click({position:{x:28,y:26}})
 const clipReady=page.waitForEvent('download')
 await btn('下载视频').click()
 const clip=await clipReady
 assert.equal(clip.suggestedFilename(),'canvas-video-end.webm')
 const source=await page.evaluate(async()=>{
    const get=r=>new Promise((ok,fail)=>{r.onsuccess=()=>ok(r.result);r.onerror=()=>fail(r.error)})
    const db=await get(indexedDB.open('infinite-canvas-v1'))
    try {
       const blob=await get(db.transaction('media_files').objectStore('media_files').get('file:clip'))
       return Array.from(new Uint8Array(await blob.arrayBuffer()))
    } finally { db.close() }
 })
 assert(source.length>0)
 assert.deepEqual(readFileSync(await clip.path()),Buffer.from(source))
 console.log('PASS video download matches original WebM bytes and filename')
 await btn("分享画布").click()
 const choose=dlg.getByLabel("分享范围")
 await choose.selectOption("chain")
 assert((await dlg.innerText()).includes('4 个步骤 · 3 条连线'))
 const chain=await save('chain.html')
 assert(!chain.includes('备选段落')&&chain.includes('故事起点'))
 await choose.selectOption("selection");assert((await dlg.innerText()).includes('1 个步骤 · 0 条连线'))
 await choose.selectOption("all")
 await dlg.locator("summary").click();await btn("打开对象存储设置").click()
 await btn("阿里云 OSS").click()
 await field('region').fill('oss-cn-hangzhou');await field('bucket').fill('film-fixture')
 await field('accessKeyId').fill("DEMOACCESS");await field('secretAccessKey').fill("FAKE_SECRET")
 await page.keyboard.press('Escape');await dlg.waitFor({state:'hidden'})
 await btn('分享画布').click();await btn('生成并复制链接').click()
 await page.getByLabel("只读链接").waitFor()
 const oss=await page.getByLabel("只读链接").inputValue()
 assert(oss.startsWith(host+'#v1.')&&oss!==link);assert.equal(bucket.size,8)
 await recipient(oss,'encrypted')
 console.log('PASS selected node only, upstream closure, settings shortcut and OSS signed encrypted rollout')
} catch(e){console.error((await dlg.innerText({timeout:600}).catch(()=>'' )).slice(-280));throw e}
finally{await browser.close()}
