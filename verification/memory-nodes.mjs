import {page,browser} from './base.mjs'
import assert from 'node:assert/strict'
const b=name=>page.getByRole('button',{name,exact:true}).first(),tab=name=>page.getByRole('tab',{name,exact:true}).first()
page.setDefaultTimeout(10000)
try{
 await b('新建画布').click();await b('Agent').click()
 const area=page.getByLabel('聊天内容')
 await tab('记忆').click();await page.locator('[data-project-memory]').waitFor();await tab('聊天').click()
 await area.fill('记住：女主·服装：黑色防雨外套');await area.press('Enter')
 await b('预览本轮记忆').waitFor()
 await b('收起面板').click()
 for(const label of ['图片','视频']){
   await b(label).click()
   const panel=page.locator('.canvas-composer').first();await panel.waitFor()
   const slot=panel.locator('[contenteditable=true]').first()
   await slot.fill('保留原文 '+label)
   await panel.getByRole('button',{name:'带入项目记忆'}).click()
   const dlg=page.getByRole('dialog').last()
   const cb=dlg.getByRole('checkbox',{name:'女主·服装'})
   assert.equal(await cb.isChecked(),false)
   await cb.check();await b('带入提示词 · 1').click()
   await page.getByRole("dialog").last().waitFor({state:'hidden'})
   const text=await slot.innerText()
   assert(text.includes('黑色防雨外套')&&text.includes('保留原文'))
   console.log('PASS',label,'node explicit selection and retained draft')
   await page.keyboard.press('Escape')
 }
} finally {await browser.close()}
