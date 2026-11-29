'use client';

import Script from 'next/script';
import {useEffect, useState} from 'react';
import {analyticsPageview,installToolQueryAnalytics,registerArtAnalyticsCategories,toolFromPath,trackToolEvent,type SiteAnalyticsConfig} from '@/lib/site-analytics';
import {ART_CATEGORY_OPTIONS} from '@/features/info-sections/arts/constants';

declare global {
  interface Window {tofHubAnalytics?: (type:string, payload:Record<string,unknown>) => ReturnType<typeof analyticsPageview>}
}

export function SiteAnalytics({config}: {config:SiteAnalyticsConfig}) {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    if ((navigator as Navigator & {globalPrivacyControl?:boolean}).globalPrivacyControl) return;
    registerArtAnalyticsCategories(ART_CATEGORY_OPTIONS.map(option=>option.id));
    window.tofHubAnalytics = (type, payload) => payload.name&&!config.eventsEnabled?false:analyticsPageview(type, payload, window.location.origin);
    const restoreFetch=config.eventsEnabled?installToolQueryAnalytics():()=>undefined;
    setReady(true);
    const interaction=(event:Event)=>{
      if(!config.eventsEnabled||!event.isTrusted||!(event.target instanceof Element))return;
      const tool=toolFromPath(location.pathname);
      if(!tool)return;
      const control=event.target.closest('button,a,input,select,[role="tab"],[role="button"]');
      if(!control)return;
      const action=event.type==='change'?(control.matches('input[type="search"]')?'search':'change')
        :control.matches('a[download]')?'download':control.getAttribute('role')==='tab'?'tab':control.hasAttribute('aria-pressed')?'filter':control.matches('button,[role="button"]')?'button':null;
      if(action)trackToolEvent('tool_interaction',{tool,action,...(location.pathname.startsWith('/info/arts')?{section:'arts',category:control.getAttribute('data-val')??new URL(location.href).searchParams.get('cat')??'all'}:{})});
    };
    document.addEventListener('click',interaction,true);document.addEventListener('change',interaction,true);
    const media=()=>{if(config.eventsEnabled)trackToolEvent('media_fallback',{tool:toolFromPath(location.pathname)??'info',source:'secondary',fallback:true});};
    window.addEventListener('tof-media-fallback',media);
    return () => {restoreFetch();delete window.tofHubAnalytics;document.removeEventListener('click',interaction,true);document.removeEventListener('change',interaction,true);window.removeEventListener('tof-media-fallback',media);};
  }, [config.eventsEnabled]);
  if (!ready) return null;
  return <Script id="tof-site-analytics" src={config.scriptUrl} strategy="afterInteractive"
    data-website-id={config.websiteId} data-domains={config.domains}
    data-before-send="tofHubAnalytics" data-exclude-search="true" data-exclude-hash="true"
    data-do-not-track="true"/>;
}
