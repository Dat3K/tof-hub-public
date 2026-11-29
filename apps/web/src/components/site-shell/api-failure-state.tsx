'use client';

import {Button, EmptyState} from '@tof-hub/ui';
import type {Locale} from '@tof-hub/i18n';
import type {ApiFailure} from '@/lib/api-response';
import {apiFailureCopy} from '@/lib/api-failure-copy';
import {localeText} from '@/lib/i18n/text';

export function ApiFailureState({failure, locale, onRetry}: {failure: ApiFailure; locale: Locale; onRetry?: () => void}) {
  const copy = apiFailureCopy(failure, locale);
  const t = localeText(locale);
  return <EmptyState title={copy.title} description={copy.description}
    action={onRetry ? <Button onClick={onRetry}>{t('Retry loading', 'Повторить загрузку')}</Button> : undefined}/>;
}
