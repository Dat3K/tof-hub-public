/** Display conversion snapshot, not a live quote. KR counter units confirmed by the user on 2026-11-30. */
export const KOREAN_TOP_UP_USD_RATE={wonPerUsd:1339.25,date:'2026-11-30'} as const;
/** Manual presentation policy requested 2026-12-08; not a live FX quote.
 * Taiwan uses the requested /100 native-currency convention pending receipt validation. */
export const TAIWAN_TOP_UP_USD_RATE={twdPerUsd:32,date:'2026-12-08',source:'manual'} as const;

/** Capture counters stay raw: Global uses cents USD; Korea uses hundredths of KRW. */
export function topUpAmount(raw:number|string,region?:string|null) {
  if(typeof raw==='string'&&!raw.trim())return null;
  const value=Number(raw);
  if(!Number.isFinite(value)||value<0)return null;
  const amount=value/100;
  return region==='TW'
    ?{currency:'TWD' as const,amount,usd:amount/TAIWAN_TOP_UP_USD_RATE.twdPerUsd,approximate:true}
    :region==='KR'
    ?{currency:'KRW' as const,amount,usd:amount/KOREAN_TOP_UP_USD_RATE.wonPerUsd,approximate:true}
    :{currency:'USD' as const,amount,usd:amount,approximate:false};
}
