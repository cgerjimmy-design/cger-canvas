import { page, browser } from './base.mjs'
import { createBucket } from '../apps/web/windows/bucket.cjs'
import assert from 'node:assert/strict'
import { randomUUID,createHash,createHmac } from 'node:crypto'

const viewer='https://cgerjimmy-design.github.io'
const original='<CORSConfiguration><CORSRule><ID>keep</ID><AllowedOrigin>https://old.example</AllowedOrigin><AllowedMethod>PUT</AllowedMethod><AllowedHeader>content-type</AllowedHeader></CORSRule><ResponseVary>false</ResponseVary></CORSConfiguration>'
const secret='fixture-secret'
const hash=(algorithm,data)=>createHash(algorithm).update(data).digest('hex')
const mac=(algorithm,key,data)=>createHmac(algorithm,key).update(data).digest()
function checkSignature(u,{method,headers}){
 const q=u.searchParams
 if(u.hostname.endsWith('myqcloud.com')){
  const auth=new URLSearchParams(headers.authorization),all={...headers,host:u.host}
  assert.equal(auth.get('q-url-param-list'),'cors')
  const names=auth.get('q-header-list').split(';')
  assert(names.includes('host'))
  const params=names.map(k=>k+'='+encodeURIComponent(all[k])).join('&')
  const key=mac('sha1',secret,auth.get('q-key-time')).toString('hex')
  const input=[method.toLowerCase(),'/','cors=',params,''].join('\n')
  assert.equal(auth.get('q-signature'),mac('sha1',key,['sha1',auth.get('q-sign-time'),hash('sha1',input),''].join('\n')).toString('hex'))
 } else {
  const scope=q.get('x-oss-credential').split('/').slice(1)
  assert.equal(scope[1],'cn-hangzhou')
  assert.equal(q.get('x-oss-security-token'),'token-fixture')
  assert.equal(q.get('x-oss-expires'),'300')
  const canon=[...q.keys()].filter(k=>k!=='x-oss-signature').sort().map(k=>k==='cors'?k:k+'='+encodeURIComponent(q.get(k))).join('&')
  const hdr=Object.keys(headers).sort().map(k=>k+':'+headers[k]+'\n').join('')
  const input=[method,'/film-fixture/',canon,hdr,'','UNSIGNED-PAYLOAD'].join('\n')
  const key=scope.reduce((key,s)=>mac('sha256',key,s),'aliyun_v4'+secret)
  const str=['OSS4-HMAC-SHA256',q.get('x-oss-date'),scope.join('/'),hash('sha256',input)].join('\n')
  assert.equal(q.get('x-oss-signature'),mac('sha256',key,str).toString('hex'))
 }
}
let xml=original,mode='',puts=0,reads=0,content='',failure,objects=0
const w=createBucket(async(url,init)=>{
 try {
  const u=new URL(url)
  assert.equal(init.redirect,'error')
  assert(!url.includes(secret))
  if(init.method==='OPTIONS'){
   assert.equal(init.headers.origin,viewer)
   assert.equal(init.headers['access-control-request-method'],'GET')
   return xml.includes(viewer)&&mode!=='mismatch' ? new Response('',{headers:{'access-control-allow-origin':viewer}}) : new Response('',{status:403})
  }
  if(u.pathname!=='/'){
   if(init.method==='PUT'){content=await init.body.text();objects++;return new Response('')}
   return new Response(content)
  }
  assert(u.searchParams.has('cors'))
  checkSignature(u,init)
  const error=(status,code)=>new Response('<Error><Code>'+code+'</Code></Error>',{status})
  if(init.method==='GET'){
   reads++
   if(mode==='denied')return error(403,'AccessDenied')
   if(mode==='missing')return error(404,'NoSuchBucket')
   if(mode==='broken')return new Response('<CORSConfiguration><CORSRule>')
   if(mode==='drift'&&reads===2)return new Response(original)
   if(mode==='mismatch'&&reads===3)return new Response(original)
   return xml?new Response(xml):error(404,'NoSuchCORSConfiguration')
  }
  assert.equal(init.method,'PUT')
  const data=await init.body.text()
  assert.equal(init.headers['content-md5'],createHash('md5').update(data).digest('base64'))
  assert.equal(init.headers['content-type'],'application/xml')
  if(mode==='noWrite')return error(403,'AccessDenied')
  xml=data;puts++
  return new Response('')
 }catch(e){failure=e;throw e}
})
const b=name=>page.getByRole('button',{name,exact:true}).first()
const fill=(key,value)=>page.locator('#object-storage-'+key).fill(value)
const check=async(expected,scenario='')=>{
 mode=scenario;reads=0
 await b('一键配置跨域').click({timeout:5000})
 await page.locator('#configure-cors:enabled').waitFor()
 if(failure)throw failure
 const result=await page.locator('#cors-result').innerText({timeout:3500})
 assert.match(result,expected)
}
try{
 for(const [url,method] of [['https://invalid.example/x','GET'],['https://a.cos.ap-test.myqcloud.com/x','DELETE'],['https://a.oss-cn-test.aliyuncs.com/?cors','GET']])
  await assert.rejects(w.handle({op:'send',id:randomUUID(),method,url,headers:{}}))
 await page.exposeFunction('sendBucket',r=>w.handle(r))
 await page.addInitScript(()=>Object.defineProperty(window,'webkit',{value:{messageHandlers:{canvasBucket:{postMessage:r=>window.sendBucket(r)}}}}))
 await page.reload({waitUntil:'domcontentloaded',timeout:45000})
 await b('对象存储').click()
 for(const oss of [false,true]){
  if(oss){await b('阿里云 OSS').click();await page.locator('#oss-sts').fill('token-fixture');xml=''}
  await fill('region',oss?'cn-hangzhou':'ap-guangzhou')
  await fill('bucket',oss?'film-fixture':'cger-demo-1250000000')
  await check(/请填写该桶/)
  await fill('accessKeyId','DEMOACCESS')
  await fill('secretAccessKey',secret)
  if(oss){
   await check(/没有读取.*oss:GetBucketCors/,'denied')
   await check(/找不到这个桶/,'missing')
   await check(/无法完整识别/,'broken')
   await check(/存储配置已变化/,'drift')
   await check(/没有写入/,'noWrite')
   assert.equal(puts,1)
  }
  await check(oss?/原有 0 条/:/原有 1 条/)
  assert.equal(reads,3)
  assert.equal(puts,oss?2:1)
  const newRule='<CORSRule><AllowedOrigin>'+viewer+'</AllowedOrigin><AllowedMethod>GET</AllowedMethod></CORSRule>'
  assert(xml.includes(newRule))
  if(!oss)assert.equal(xml.replace(newRule,''),original)
  assert(!xml.includes('*'))
  await check(/已就绪/)
  assert.equal(reads,0)
  assert.equal(puts,oss?2:1)
  await b('测试上传和回读').click()
  await page.getByText(/写入和回读内容一致/).first().waitFor({timeout:6000})
  assert.equal(objects,oss?2:1)
  assert(!(await page.locator('body').innerText()).includes(secret))
  console.log('PASS',oss?'OSS + STS':'COS','independent signature, MD5, GET only, readback, repeat, object upload')
 }
 xml=''
 await check(/回读与预期不一致/,'mismatch')
 assert.equal(puts,3)
 console.log('PASS denied, missing, malformed, concurrent update, mismatched readback, restricted native methods')
}finally{w.dispose();await browser.close()}
