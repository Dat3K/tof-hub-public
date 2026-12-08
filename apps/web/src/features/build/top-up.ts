import {formatNumber} from '@/lib/i18n/format';
import type {Locale} from '@/lib/i18n';
import {topUpAmount} from '@tof-hub/game-domain';

/**
 * Regional Top-up presentation shared by imported cards and the player directory.
 * Korea keeps its original KRW amount and marks the snapshot USD conversion approximate.
 */
export function formatTopUp(value:number|string,locale:Locale,options:{region?:string|null;usdOnly?:boolean}={}):string {
  const total=topUpAmount(value,options.region);
  if(!total)return '—';
  const amount=(value:number)=>formatNumber(value,locale,{minimumFractionDigits:2,maximumFractionDigits:2});
  const usd=`${total.approximate?'≈ ':''}${amount(total.usd)} USD`;
  return total.currency!=='USD'&&!options.usdOnly?`${amount(total.amount)} ${total.currency}\n(${usd})`:usd;
}
