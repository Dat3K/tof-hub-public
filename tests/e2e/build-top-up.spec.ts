import {test,expect} from '@playwright/test';
import {constants,createHash,generateKeyPairSync,sign} from 'node:crypto';
import fixture from '../../packages/contracts/src/__fixtures__/build-capture.json';
import {BuildCaptureSchema} from '../../packages/contracts/src/build-capture';
import {scanFixture} from '../../packages/contracts/src/__fixtures__/scan-session';

for(const region of ['TW','KR'] as const)test(`Build account shows ${region} native currency above approximate USD`,async({page})=>{
  const keys=generateKeyPairSync('rsa',{modulusLength:2048});
  const data=BuildCaptureSchema.parse({...fixture,account:{totalRechargeValue:103300},
    capture:{...fixture.capture,subject:{uid:region==='TW'?'1150001123456':'9999105123456',roleId:''},scan:scanFixture('live')}});
  const digest=createHash('sha256').update(JSON.stringify(data)).digest('hex');
  const signature=sign('sha256',Buffer.from(`tof-hub-build-capture:1:${digest}`),{key:keys.privateKey,padding:constants.RSA_PKCS1_PSS_PADDING,saltLength:32}).toString('base64url');
  await page.route('**/api/v1/build/import/public-key',route=>route.fulfill({json:{public_key_pem:keys.publicKey.export({type:'spki',format:'pem'}).toString()}}));
  await page.route('**/api/v1/build/import',route=>route.fulfill({json:{id:'regional-top-up',kind:'build-import',state:'complete',createdAt:new Date().toISOString(),result:{data,source:{digest,signature}}}}));
  await page.goto('/tools/build/');
  await page.getByLabel('Build capture file').setInputFiles({name:'regional.tofbuild',mimeType:'application/json',buffer:Buffer.from(JSON.stringify({format:'tof-hub-build-sealed',version:1}))});
  const card=page.locator('article.card');await expect(card.locator('.player')).toHaveText('Example player');
  await card.getByRole('button',{name:'Example player',exact:true}).last().hover();
  const amount=page.getByRole('tooltip').getByText(region==='TW'?'1,033.00 TWD (≈ 32.28 USD)':'1,033.00 KRW (≈ 0.77 USD)',{exact:true});
  await expect(amount).toBeVisible();
  expect(await amount.evaluate(element=>getComputedStyle(element).whiteSpace)).toBe('pre-line');
  expect(await amount.textContent()).toContain('\n(');
  expect(await amount.evaluate(element=>element.scrollWidth<=element.clientWidth+1)).toBe(true);
  await page.screenshot({path:`ignore/documentation-media/generated/build-top-up-${region}.png`});
});
