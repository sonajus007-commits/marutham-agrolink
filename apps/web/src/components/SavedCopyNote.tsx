import { useTranslation } from 'react-i18next';

/* Shown above anything rendered from a saved copy because there is no signal
 * (AGT-02). Says plainly how old it is, so an agent does not mistake a list from
 * this morning for the live one. */
export function SavedCopyNote({ savedAt }: { savedAt: number }) {
  const { t, i18n } = useTranslation();
  const time = new Date(savedAt).toLocaleTimeString(i18n.language === 'ta' ? 'ta-IN' : 'en-IN', {
    hour: 'numeric',
    minute: '2-digit',
    timeZone: 'Asia/Kolkata',
  });
  return (
    <div className="saved-copy-note" role="status">
      <span aria-hidden="true">📴</span>{' '}
      {t('agent.offline.savedCopy', {
        time,
        defaultValue:
          'No signal — showing what was saved at {{time}}. Changes since then are not shown.',
      })}
    </div>
  );
}
