import { chromium } from 'playwright';
import {pathToFileURL} from 'node:url';
export const browser = await chromium.launch({headless:true});
export const page = await browser.newPage({userAgent:'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/138.0 Safari/537.36',viewport:{width:1500,height:900}});
page.on("pageerror",e=>console.log("pageerror",e.stack?.slice(0,500)));
page.on('console',m=>{if(m.type()==="error" || m.type()==='warning') console.log(m.type(),m.text().slice(0,300))})
page.on('requestfailed',r=>console.log('fail',r.url().split('?')[0].slice(0,140)))
page.setDefaultTimeout(20000)
export const url=pathToFileURL(process.argv[2]||'local.html').href
export const show=async()=>console.log((await page.locator("body").innerText()).slice(0,900))
await page.addInitScript(()=>{
window.showDirectoryPicker=async ()=>{
const files=new Map();
return window.channel={
 name:"CGER-Canvas-MCP",
 async *values(){ for(const item of files.values())yield item; },
 async removeEntry(name){files.delete(name)},
 async getFileHandle(name,opts={}){
 if(!files.has(name)&&!opts.create)throw new DOMException("absent","NotFoundError");
 if(!files.has(name)){
 let content="";
 files.set(name,{kind:"file",name,async getFile(){return new File([content],name)},async createWritable(){return {async write(d){content=d},async close(){}}}});
 }
 return files.get(name);
 }
};
};
});
await page.route('**/*',route=>route.request().url().startsWith("http")?route.abort():route.continue());
// Complete the first offline startup before tests attach routes and reload.
// Otherwise a slow first document can be counted as part of the second one.
const startup = page.waitForEvent('requestfailed', {
 predicate:req=>req.url()==='https://api.github.com/repos/cgerjimmy-design/cger-canvas/releases/latest',
 timeout:45000
})
await page.goto(url,{timeout:45000,waitUntil:"domcontentloaded"})
await startup
