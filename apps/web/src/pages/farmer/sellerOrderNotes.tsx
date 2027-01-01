import { useTranslation } from 'react-i18next';
import { useVisitLabel } from '../../components/visitTime';
import {
  collectionVisit,
  acceptMinutesLeft,
  sellerDeclineNote,
  sellerRejectKind,
  type Order,
} from '@marutham/lib';

/**
 * The one-line notes a seller order row carries in the split views (Home tiles
 * and the Orders tab): the accept countdown on a new order, and who rejected a
 * cancelled one. Kept in one place so both screens say the same thing.
 */
export function useSellerOrderNotes() {
  const { t } = useTranslation();
  const label = useVisitLabel();

  const acceptNote = (o: Order) => {
    const mins = acceptMinutesLeft(o);
    if (mins === null) return null;
    return (
      <span className="text-warning-fg">
        {mins > 0
          ? t('farmer.orders.acceptIn', '⏱ Accept within {{mins}} min', { mins })
          : t('farmer.orders.acceptClosing', '⏱ Accept now — window closing')}
      </span>
    );
  };

  const rejectNote = (o: Order) => {
    const kind = sellerRejectKind(o);
    if (kind === 'declined') {
      const why = sellerDeclineNote(o);
      return (
        <span className="text-fg-muted">
          {t('farmer.orders.rejDeclined', 'Declined by you')}
          {why ? ` — ${why}` : ''}
        </span>
      );
    }
    if (kind === 'collection') {
      return (
        <span className="text-danger">
          {t('farmer.orders.rejCollection', 'Not accepted at collection')}
        </span>
      );
    }
    return (
      <span className={kind === 'missed' ? 'text-danger' : 'text-fg-muted'}>
        {kind === 'missed'
          ? t('farmer.orders.rejMissed', 'Not accepted in time — auto-cancelled')
          : t('farmer.orders.rejOther', 'Cancelled by the customer or Marutham')}
      </span>
    );
  };

  /** When the VCO will come, while the parcel is still with the seller. */
  const visitNote = (o: Order) => {
    const v = collectionVisit(o);
    if (!v) return null;
    const when = label(v.from, v.to);
    return v.passed ? (
      <span className="text-warning-fg">
        ⏱{' '}
        {t('farmer.orders.visitPassed', 'Collection was due {{when}}. Not collected yet.', {
          when,
        })}
      </span>
    ) : (
      <span className="text-primary">
        🕑 {t('farmer.orders.visitAt', 'Collection: {{when}}', { when })}
      </span>
    );
  };

  return { acceptNote, rejectNote, visitNote };
}
