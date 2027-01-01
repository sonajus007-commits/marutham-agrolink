import { useTranslation } from 'react-i18next';
import { Button, Modal } from '@marutham/ui';
import { ApiError, type StaffHoldings } from '@marutham/api-client';
import { fmtMoney } from '@marutham/lib';

export interface HoldingBlock {
  holdings: StaffHoldings;
  canForce: boolean;
}

/** The "they still hold something" answer to a block / removal, or null for any other error. */
export function holdingBlock(e: unknown): HoldingBlock | null {
  if (!(e instanceof ApiError) || !e.payload || typeof e.payload !== 'object') return null;
  const p = e.payload as { reason?: string; can_force?: boolean; holdings?: StaffHoldings };
  return p.reason === 'holding' && p.holdings
    ? { holdings: p.holdings, canForce: !!p.can_force }
    : null;
}

/* What a staff member still has, shown before their account is stopped. */
export function HoldingsDialog({
  block,
  name,
  confirmLabel,
  busy,
  onConfirm,
  onClose,
}: {
  block: HoldingBlock | null;
  name: string;
  /** The action again, e.g. "Block anyway". */
  confirmLabel: string;
  busy: boolean;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const h = block?.holdings;
  return (
    <Modal
      open={!!block}
      title={t('admin.hold.title', 'They still have work in hand')}
      subtitle={name}
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            {t('admin.users.cancel')}
          </Button>
          {block?.canForce ? (
            <Button variant="danger" onClick={onConfirm} disabled={busy}>
              {busy ? '…' : confirmLabel}
            </Button>
          ) : null}
        </>
      }
    >
      {h ? (
        <ul className="flex flex-col gap-3 text-sm text-fg">
          {h.in_hand.length ? (
            <li>
              <b>
                📦 {t('admin.hold.inHand', 'Parcels with them')}: {h.in_hand.length}
              </b>
              <div className="break-words text-2xs text-fg-muted">{h.in_hand.join(', ')}</div>
              <div className="text-2xs text-danger">
                {block.canForce
                  ? t('admin.hold.inHandHint', 'The hub will be told to get these back.')
                  : t(
                      'admin.hold.inHandStop',
                      'Get these back before removing them. To stop them signing in now, block the login on the Users page.',
                    )}
              </div>
            </li>
          ) : null}
          {h.jobs.length ? (
            <li>
              <b>
                🛵 {t('admin.hold.jobs', 'Jobs not collected yet')}: {h.jobs.length}
              </b>
              <div className="break-words text-2xs text-fg-muted">{h.jobs.join(', ')}</div>
              <div className="text-2xs text-fg-muted">
                {t(
                  'admin.hold.jobsHint',
                  'These are taken off them, and whoever assigned them is asked to pick someone else.',
                )}
              </div>
            </li>
          ) : null}
          {h.cod_count ? (
            <li>
              <b>
                💵{' '}
                {t('admin.hold.cod', 'Cash collected in the last {{days}} days', {
                  days: h.cod_days,
                })}
                : {fmtMoney(h.amount)}
              </b>
              <div className="text-2xs text-fg-muted">
                {t(
                  'admin.hold.codHint',
                  'The app does not record cash hand-over yet. Check that they have handed it in.',
                )}
              </div>
            </li>
          ) : null}
        </ul>
      ) : null}
    </Modal>
  );
}
