import {describe,expect,it} from 'vitest';
import {topUpAmount} from './top-up';

describe('regional Top-up amounts',()=>{
  it('reads the confirmed Korean counter as hundredths of won',()=>{
    const first=topUpAmount('379872872','KR')!;
    expect(first).toMatchObject({currency:'KRW',amount:3798728.72,approximate:true});
    expect(first.usd).toBeCloseTo(2836.46,2);
    expect(topUpAmount('145228689','KR')!.usd).toBeCloseTo(1084.40,2);
  });
  it('preserves Global cents and captured zero',()=>{
    expect(topUpAmount(190806,'EU')).toEqual({currency:'USD',amount:1908.06,usd:1908.06,approximate:false});
    expect(topUpAmount(0,'KR')).toMatchObject({currency:'KRW',amount:0,usd:0});
  });
  it.each(['',' ', 'bad','Infinity',-1])('rejects unavailable or invalid counter %s',raw=>{
    expect(topUpAmount(raw,'KR')).toBeNull();
  });
});
