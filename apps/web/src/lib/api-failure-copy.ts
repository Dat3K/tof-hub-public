import type {Locale} from '@tof-hub/i18n';
import type {ApiFailure} from './api-response';
import {localeText} from './i18n/text';

export function apiFailureCopy(failure: ApiFailure, locale: Locale) {
  const t = localeText(locale);
  return failure === 'maintenance'
    ? {title: t('Maintenance in progress', 'Идёт техническое обслуживание'),
      description: t('We’re updating the service. Please try again a little later.', 'Мы обновляем сервис. Попробуйте зайти чуть позже.')}
    : failure === 'preparing'
    ? {title: t('Rankings are being updated', 'Рейтинг обновляется'),
      description: t('The rankings will appear when the calculations are ready. Please try again later.', 'Рейтинг появится, когда расчёты будут готовы. Попробуйте чуть позже.')}
    : failure === 'rate-limit'
    ? {title: t('Too many requests', 'Слишком много запросов'),
      description: t('Please wait a moment before trying again.', 'Подождите немного и попробуйте ещё раз.')}
    : failure === 'unavailable'
    ? {title: t('Service temporarily unavailable', 'Сервис временно недоступен'),
      description: t('We couldn’t load the data right now. Please try again a little later.', 'Сейчас не удалось загрузить данные. Попробуйте чуть позже.')}
    : {title: t('Something went wrong', 'Произошла непредвиденная ошибка'),
      description: t('We’ll work to fix it as soon as possible. Please try again later.', 'Постараемся исправить её как можно скорее. Попробуйте позже.')};
}
