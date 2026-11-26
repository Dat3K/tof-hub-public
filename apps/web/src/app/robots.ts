import type { MetadataRoute } from 'next';
import { getSiteOrigin } from '@/lib/seo';

export default function robots(): MetadataRoute.Robots {
  const origin = getSiteOrigin();

  return {
    rules: [
      {
        userAgent: '*',
        allow: '/',
        disallow: [
          '/datamine-builder/',
          '/info/tools/',
          '/tools/build/mockup/',
          '/tools/solo/',
          '/api/',
        ],
      },
      {
        userAgent: ['meta-externalagent', 'GPTBot', 'ClaudeBot', 'Bytespider', 'CCBot'],
        allow: '/',
        disallow: [
          '/datamine-builder/',
          '/info/tools/',
          '/tools/build/mockup/',
          '/tools/solo/',
          '/api/',
          '/datamine/items/?*',
          '/datamine/oow/?*',
          '/info/cosmetics/?*',
          '/info/relics/?*',
          '/*?*mode=',
          '/*?*item=',
          '/*?*outfit=',
          '/*?*relic=',
          '/*?*q=',
          '/*?*sort=',
          '/*?*filter=',
          '/*?*vs=',
        ],
      },
    ],
    sitemap: `${origin}/sitemap.xml`,
  };
}
