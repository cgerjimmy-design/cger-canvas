import {makeIndex,upsert,categoryOf,referenceData,localCommand,draftFact} from '../packages/workbench/src/lib/agent/project-memory.ts'
import assert from 'node:assert/strict'
import {performance} from 'node:perf_hooks'
const row=(id,title,text)=>({id:String(id),title,text,category:categoryOf(title),past:[],source:'手动填写',at:id,manual:false})
const sample=[
 ['林夏（小夏）·服装','白色风衣，左袖口一枚木扣'],
 ['林夏·声音','低哑气声，语速缓慢'],['陈默·声音','鼻音轻，尾音短'],['陈默·衣服','暗纹灰衬衫'],
 ['第8集·地点','玻璃长廊'],['第9集·地点','天台'],['第9集·服装','长风衣'],['制作进度','完成第一个镜头，下一步进棚'],['整体色调','低饱和青色'],
 ['交付比例','竖画幅'],['第12集·林夏·服装','红色短衫'],['林冬·声音','中音'],
 ['林夏·发型','高马尾'],['林夏·场景','码头'],['顾悦·服装','薄款牛仔外套'],['顾悦·声音','轻柔'],
]
let rows=sample.map(([a,b],i)=>row(i,a,b))
const checks=[
 ['林夏穿什么',[0]],['小夏的外套',[0]],['林夏和陈默的服装',[0,3]],['陈默的嗓音',[2]],['小夏的声线',[1]],['第八集场景',[4]],['第9集地点',[5]],['第九集服装',[6]],['第十二集林夏的外套',[10]],['上次做到哪了',[7]],['沿用原来的颜色',[8]],['输出画幅',[9]],['林冬的声音',[11]],['林夏的发型',[12]],['林夏的场景',[13]],['顾悦穿搭',[14]],['给顾悦配音',[15]],['林夏的声线和陈默的声线',[1,2]],
 ['第10集的服装',[]],['第八集的服装',[]],['顾云穿什么',[]],['另一个人的配音',[]],['这周天气怎么样',[]],['',[]],
]
const ix=makeIndex(rows);let matches=0
for(const [q,expected] of checks){
 const ids=ix.recommend(q).map(h=>Number(h.row.id)).sort((a,b)=>a-b)
 if(String(ids)!==String(expected))console.log('MISS',q,'wanted',expected,'found',ids)
 else matches++
}
const changed=upsert(rows,draftFact('林夏（小夏）·服装：黄色新衣','手动修订'),'0')
assert(!referenceData(makeIndex(changed).recommend("小夏穿什么").map(h=>h.row)).includes('木扣'))
assert.equal(changed[0].past[0].text,rows[0].text)
assert.throws(()=>upsert(rows,draftFact("secret: Authorization: Bearer synthetic-no-real-key","测试"),'q'))
assert.equal(localCommand('请记住林夏的服装改为红风衣').action,'save')
assert.equal(localCommand('你还记住了吗？'),undefined)
const big=[]
const names=['服装','声线','场景','发型']
for(let i=0;i<3000;i++){
 const person='cast'+String(i).padStart(4,'0')
 for(let j=0;j<4;j++)big.push(row(big.length,person+'·'+names[j],['青灰立领大衣，左边袖口有磨损。','中低音，句尾收住。','走廊尽头靠北窗的位置。','黑色齐肩短发，向左分。'][j]+' 版本 '+i))
}
const questions=Array.from({length:600},(_,i)=>{
 const id=(i*149)%3000, facet=i%4, token='cast'+String(id).padStart(4,'0')
 return {id:4*id+facet,token,q:token+['穿什么','的嗓音','的场景','的发型'][facet],facet}
})
const init=performance.now(),index=makeIndex(big),build=performance.now()-init
const lookup=({q})=>index.recommend(q).map(r=>r.row)
const scan=({token,facet})=>big.filter(r=>r.title.startsWith(token)&&r.title.endsWith(names[facet]))
for (const q of questions.slice(0,80)){lookup(q);scan(q)}
const measure=(fn,q,t)=>{const a=performance.now();const hit=fn(q);t.push(performance.now()-a);assert.deepEqual(hit.map(x=>Number(x.id)),[q.id]);return hit}
const a=[],b=[],sizes=[]
for(const [i,q] of questions.entries()){
 if(i%2===0)measure(scan,q,a)
 const hit=measure(lookup,q,b)
 if(i%2!==0)measure(scan,q,a)
 sizes.push(referenceData(hit).length)
}
function dist(arr){arr.sort((a,b)=>a-b);return {p50:arr[Math.floor(arr.length*.5)],p95:arr[Math.floor(arr.length*.95)]}}
console.log(JSON.stringify({node:process.version,os:process.platform,cases:checks.length,exact:matches,rows:big.length,buildMs:build,queries:questions.length,scanMs:dist(a),indexMs:dist(b),medianSpeedup:dist(a).p50/dist(b).p50,allFactCharacters:referenceData(big).length,selectedCharacters:dist(sizes)},null,2))
assert.equal(matches,checks.length)
