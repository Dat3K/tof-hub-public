'use client';

import { useContext, useEffect } from 'react';
import { translateUiText } from '@tof-hub/i18n';
import { I18nContext } from '@/lib/i18n/context';
import { pageTitle } from '@/lib/seo';

/** Tab title follows the selection: the open entity's name, otherwise the short section name. */
export function useInfoDocumentTitle(section: string, entityName?: string | null): void {
  const locale = useContext(I18nContext)?.locale ?? 'en';

  useEffect(() => {
    const next = pageTitle(entityName || translateUiText(section, locale));
    if (document.title !== next) document.title = next;
  }, [entityName, locale, section]);
}
