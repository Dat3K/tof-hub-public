import {describe,expect,it} from 'vitest';
import {formatTopUp} from './top-up';

describe('Top-up presentation',()=>{
  it('keeps KRW alongside approximate USD on Tools and only USD in the directory',()=>{
    expect(formatTopUp('379872872','en',{region:'KR'})).toBe('3,798,728.72 KRW (≈ 2,836.46 USD)');
    expect(formatTopUp('379872872','en',{region:'KR',usdOnly:true})).toBe('≈ 2,836.46 USD');
    expect(formatTopUp('145228689','ru',{region:'KR'})).toBe('1 452 286,89 KRW (≈ 1 084,40 USD)');
    expect(formatTopUp(190806,'en',{region:'EU'})).toBe('1,908.06 USD');
  });
  it('keeps missing counters distinct from captured zero',()=>{
    expect(formatTopUp('','en',{region:'KR'})).toBe('—');
    expect(formatTopUp(0,'en',{region:'KR'})).toBe('0.00 KRW (≈ 0.00 USD)');
  });
});
