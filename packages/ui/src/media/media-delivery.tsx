'use client';
import React,{createContext,useContext,useEffect,useMemo,useState,useSyncExternalStore} from 'react';

export interface MediaDeliveryConfig {origin:string;manifest:string;timeoutMs?:number;cooldownMs?:number}
export function mediaTimeout(milliseconds:number) {
  if(typeof AbortSignal.timeout==='function')return AbortSignal.timeout(milliseconds);
  const controller=new AbortController();setTimeout(()=>controller.abort(),milliseconds);return controller.signal;
}
type State='unknown'|'ready'|'cooldown';
function delivery(config:MediaDeliveryConfig) {
  let state:State='unknown',until=0,pending:Promise<void>|null=null;
  const missing=new Set<string>();
  const listeners=new Set<()=>void>();
  const publish=(next:State)=>{state=next;for(const listener of listeners)listener();};
  const trip=()=>{until=Date.now()+(config.cooldownMs??60_000);publish('cooldown');};
  const probe=()=>{
    if(pending||Date.now()<until)return pending;
    pending=fetch(config.origin+'/tof-media-ready.json',{credentials:'omit',referrerPolicy:'no-referrer',cache:'no-store',signal:mediaTimeout(config.timeoutMs??2000)})
      .then(async response=>{if(!response.ok)throw new Error();const value=await response.json();if(value.manifest!==config.manifest)throw new Error();publish('ready');})
      .catch(trip).finally(()=>{pending=null;});
    return pending;
  };
  const failure=(src:string)=>{
    if(state==='cooldown')return;
    trip();
    if(typeof window!=='undefined')window.dispatchEvent(new Event('tof-media-fallback'));
    void fetch(src,{method:'HEAD',credentials:'omit',referrerPolicy:'no-referrer',signal:mediaTimeout(config.timeoutMs??2000)})
      .then(response=>{if(response.status===404){missing.add(src.slice(config.origin.length));if(missing.size>128)missing.delete(missing.values().next().value!);until=0;publish('ready');}}).catch(()=>undefined);
  };
  return {subscribe:(listener:()=>void)=>{listeners.add(listener);return()=>{listeners.delete(listener);};},snapshot:()=>state,
    probe,trip,failure,source:(src:string)=>{
      // Opt-in full-size public PNG only. Critical previews/WebP and private URLs stay same-origin.
      if(state!=='ready'||missing.has(src)||!/^\/(?:game-assets|datamine\/shared\/media)\/[^?#]+\.png$/i.test(src)||src.includes('..'))return src;
      return config.origin+src;
    }};
}
type Delivery=ReturnType<typeof delivery>;
const Context=createContext<Delivery|null>(null);
export function MediaDeliveryProvider({config,children}:{config:MediaDeliveryConfig|null;children:React.ReactNode}) {
  const source=useMemo(()=>config?delivery(config):null,[config]);
  useEffect(()=>{if(!source)return;void source.probe();const timer=setInterval(()=>void source.probe(),30_000);return()=>clearInterval(timer);},[source]);
  return <Context.Provider value={source}>{children}</Context.Provider>;
}
const noopSubscribe=()=>()=>undefined;
const unknown=()=>'unknown' as const;
/** A loaded image stays fixed across recovery. Only future/unloaded media changes origin. */
export function useDeliveredMedia(src:string) {
  const source=useContext(Context);
  const status=useSyncExternalStore(source?.subscribe??noopSubscribe,source?.snapshot??unknown,unknown);
  const [choice,setChoice]=useState({original:src,url:src,loaded:false});
  const selected=choice.original===src?choice:{original:src,url:source?.source(src)??src,loaded:false};
  useEffect(()=>{setChoice(current=>{
    if(current.original===src&&current.loaded)return current;
    const url=source?.source(src)??src;
    return current.original===src&&current.url===url?current:{original:src,url,loaded:false};
  });},[src,source,status]);
  return {src:selected.url,onLoad:()=>setChoice(current=>({...current,loaded:true})),onError:()=>{
    if(selected.url===src)return;
    source?.failure(selected.url);setChoice({original:src,url:src,loaded:false});
  }};
}
