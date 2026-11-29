import React from 'react';
import {act,cleanup,fireEvent,render,screen,waitFor} from '@testing-library/react';
import {afterEach,describe,expect,it,vi} from 'vitest';
import {MediaDeliveryProvider,useDeliveredMedia} from './media-delivery';
const config={origin:'https://assets.example.test',manifest:'a'.repeat(64)};
function Image({src}:{src:string}) {const media=useDeliveredMedia(src);return <img alt="preview" src={media.src} onLoad={media.onLoad} onError={media.onError}/>;}
afterEach(()=>{cleanup();vi.unstubAllGlobals();});
describe('public media delivery',()=>{
  it('keeps critical WebP local and falls back once for a failing PNG origin',async()=>{
    const fetch=vi.fn(async(_url:unknown,init?:RequestInit)=>init?.method==='HEAD'?{status:503}:({ok:true,json:async()=>({manifest:config.manifest})}));
    vi.stubGlobal('fetch',fetch);
    const view=render(<MediaDeliveryProvider config={config}><Image src="/game-assets/preview.webp"/></MediaDeliveryProvider>);
    await waitFor(()=>expect(fetch).toHaveBeenCalled());
    expect(screen.getByAltText('preview').getAttribute('src')).toBe('/game-assets/preview.webp');
    view.rerender(<MediaDeliveryProvider config={config}><Image src="/game-assets/art.png"/></MediaDeliveryProvider>);
    await waitFor(()=>expect(screen.getByAltText('preview').getAttribute('src')).toBe(config.origin+'/game-assets/art.png'));
    fireEvent.error(screen.getByAltText('preview'));
    await waitFor(()=>expect(screen.getByAltText('preview').getAttribute('src')).toBe('/game-assets/art.png'));
    fireEvent.load(screen.getByAltText('preview'));
    await act(async()=>undefined);
    expect(fetch).toHaveBeenCalledWith(config.origin+'/tof-media-ready.json',expect.objectContaining({credentials:'omit',referrerPolicy:'no-referrer'}));
  });
  it('does not send private or mismatched-release media to the secondary',async()=>{
    vi.stubGlobal('fetch',vi.fn(async()=>({ok:true,json:async()=>({manifest:'b'.repeat(64)})})));
    const view=render(<MediaDeliveryProvider config={config}><Image src="/game-assets/art.png"/></MediaDeliveryProvider>);
    await act(async()=>undefined);
    expect(screen.getByAltText('preview').getAttribute('src')).toBe('/game-assets/art.png');
    view.rerender(<MediaDeliveryProvider config={config}><Image src="/private/user.png"/></MediaDeliveryProvider>);
    expect(screen.getByAltText('preview').getAttribute('src')).toBe('/private/user.png');
  });
});
