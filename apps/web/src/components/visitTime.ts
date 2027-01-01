import { useTranslation } from 'react-i18next';
import { dateLocale, istDay } from '@marutham/lib';

/** "Today, 2 pm – 4 pm" for a collection window, always in Indian time. */
export function useVisitLabel() {
  const { t, i18n } = useTranslation();
  return (from: string, to: string, now = Date.now()) => {
    const locale = dateLocale(i18n.language);
    const clock = (v: string) =>
      new Date(v).toLocaleTimeString(locale, {
        hour: 'numeric',
        ...(new Date(v).getUTCMinutes() === 30 ? {} : { minute: '2-digit' as const }),
        hour12: true,
        timeZone: 'Asia/Kolkata',
      });
    const day =
      istDay(from) === istDay(now)
        ? t('visit.today', 'Today')
        : istDay(from) === istDay(now + 864e5)
          ? t('visit.tomorrow', 'Tomorrow')
          : new Date(from).toLocaleDateString(locale, {
              day: 'numeric',
              month: 'short',
              timeZone: 'Asia/Kolkata',
            });
    return `${day}, ${clock(from)} – ${clock(to)}`;
  };
}
