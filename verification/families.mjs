import assert from 'node:assert/strict'
import { page, browser } from './base.mjs'

import { catalogItem as item } from './video-catalog.mjs'

const first = [
  item('a-seedance2.5-fast','seconds',0.12), item('b-seedance-2-0','videos',3),
  item('b-seedance2.5-flash','videos',4), item('one-happywan','seconds',0.5),
  item('two-wan3','videos',7), item('c-kling4.0','seconds',0.3),
  item('a-nano-banana-3','image_count',0.5,'image'), item('b-gpt-image-2.6','image_count',0.7,'image'),
  item('a-lyria','audio',1,'audio'), item('b-suno','audio',2,'audio')
]
const second = [
  item('b-seedance2.5-flash','videos',2), item('b-seedance2.0-mini','seconds',0.03),
  item('C-Seedance-2.5','seconds',0.08), item('b-minimax-h3-flat-768p','videos',6)
]
const headers = {'access-control-allow-origin':'*','access-control-allow-headers':'*','access-control-allow-methods':'GET'}
const unexpected = []
await page.route('https://**/*',route => {
  const req = route.request(), path = new URL(req.url()).pathname
  const rows = req.headers().authorization === 'Bearer demo-series-B' ? second : first
  if (req.method() === 'OPTIONS') return route.fulfill({status:204,headers})
  if (path === '/v1/models') assert.equal(new URL(req.url()).searchParams.get('view'), 'lines')
  const json = path === '/v1/balance' ? {currency:'CNY',available_balance:'10'} :
    path === '/v1/models' ? {object:'list', data:rows} : rows.find(m => path === '/v1/models/'+m.id)
  if (req.method() === 'GET' && json) return route.fulfill({status:200,headers,json})
  unexpected.push(path)
  return route.abort()
})
const btn = (name, root=page) => root.getByRole('button',{name,exact:true}).first()
const wait = ms => page.waitForTimeout(ms)
const esc = async () => {await page.keyboard.press('Escape'); await wait(320)}
const pop = page.locator('[data-slot="popover-content"]:has([aria-label="模型列表"])')
const rows = pop.getByRole('option')
const tag = async (name, root=pop) => btn(name,root.getByRole('group',{name:'模型系列'})).click()
const fees = async () => (await rows.allInnerTexts()).map(t => {
  const price = t.match(/¥([\d.]+)\/([条秒])/)
  return price && '¥' + Number(price[1]) + '/' + price[2]
})
const key = async (suffix,n) => {
  const input = page.locator('input[type=password]').first()
  await input.fill('demo-series-'+suffix)
  await input.blur()
  await page.getByText('已同步 '+n+' 个可用模型',{exact:true}).first().waitFor()
}
try {
  await btn('API Key').click()
  await page.locator('input[type=password]').first().waitFor()
  assert.equal(await page.locator('article input[type=checkbox]').count(),0)
  assert.doesNotMatch(await page.locator('body').innerText(),/bd-seedance2\.5|gpt-image-2\.6-sunburst-02|deepseek-v4\.1-flash-01/)
  await key('A',first.length)
  await tag('Seedance 2.5',page)
  await page.getByText('全选当前列表',{exact:true}).click()
  assert.equal(await page.locator('article input[type=checkbox]:checked').count(),2)
  await btn('取消选择').click()
  await btn('新增分组').click()
  await key('B',second.length)
  await esc()
  await btn('新建画布').click()
  await btn('视频').click()
  const node = page.locator('[data-node-panel]').first()
  const model = node.locator('button[aria-haspopup=dialog]').first()
  await model.click()
  await rows.first().waitFor()
  assert.deepEqual(await fees(),['¥2/条','¥3/条','¥4/条','¥6/条','¥7/条','¥0.03/秒','¥0.08/秒','¥0.12/秒','¥0.3/秒','¥0.5/秒'])
  await tag('Seedance 2.0')
  assert.deepEqual(await fees(),['¥3/条','¥0.03/秒'])
  await tag('HappyWan')
  assert.equal(await rows.count(),1)
  await tag('Wan 3.0')
  assert.equal(await rows.count(),1)
  await tag('Seedance 2.5')
  assert.deepEqual(await fees(),['¥2/条','¥4/条','¥0.08/秒','¥0.12/秒'])
  const input = pop.getByRole('textbox')
  await input.fill('按秒')
  assert.deepEqual(await fees(),['¥0.08/秒','¥0.12/秒'])
  await input.fill('missing')
  assert.equal(await rows.count(),0)
  await btn('清空搜索',pop).click()
  await input.fill('seedance2.5 按条')
  assert.deepEqual(await fees(),['¥2/条','¥4/条'])
  const firstGroup = await rows.first().getAttribute('title')
  assert(firstGroup.includes('分组 2'))
  await input.press('ArrowDown')
  await input.press('ArrowUp')
  await input.press('Enter')
  await pop.waitFor({state:'hidden'})
  assert.equal(await model.getAttribute('title'), firstGroup)
  assert((await model.getAttribute('title')).includes('分组 2'))
  assert((await model.innerText()).includes('b-seedance2.5-flash'))
  assert((await model.innerText()).includes('线路 1 · 按条'))
  console.log('PASS family tabs, cross-Key unit + price order, keyboard, search and exact binding')
  await esc()
  await btn('模型工作台').click()
  const panel = page.locator('.cw-panel')
  await btn('CGER Key', panel).click()
  await btn('视频',panel).click()
  const pick = btn('CGER 模型',panel)
  await page.getByLabel('CGER 分组').selectOption({index:0})
  await pick.click()
  await tag('Seedance 2.5')
  assert.deepEqual(await fees(),['¥4/条','¥0.12/秒'])
  await esc()
  await page.getByLabel('CGER 分组').selectOption({index:1})
  await pick.click()
  await tag('Seedance 2.5')
  assert.deepEqual(await fees(),['¥2/条','¥0.08/秒'])
  await rows.first().click()
  await page.getByLabel('CGER 分组').selectOption({index:0})
  for(const [kind,label] of [['音频','Lyria'],['图片','Nano Banana 3']]){
    await btn(kind,panel).click()
    await pick.click()
    await tag(label)
    assert.equal(await rows.count(),1)
    await esc()
  }
  assert.deepEqual(unexpected,[])
  console.log('PASS scoped workbench, image + audio families, no generation requests')
} catch(e) {
  await page.screenshot({path:'families-error.png'})
  throw e
} finally {await browser.close()}
