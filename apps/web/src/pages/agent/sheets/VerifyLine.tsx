import { useTranslation } from 'react-i18next';
import { COLLECTION_REJECT_REASONS, type CollectionRejectReason } from '@marutham/api-client';
import type { OrderItem } from '@marutham/lib';

/** What the VCO has settled about one line. */
export interface LineCheck {
  /** Starts at the ordered quantity; null when they cleared the box. */
  qty: number | null;
  /** They ticked it, or typed a weight. The pre-filled number alone is not a check. */
  checked: boolean;
  /** Refusing the line: '' until a reason is chosen; null = not refused. */
  reject: CollectionRejectReason | '' | null;
}

export const isLineDone = (c: LineCheck | undefined) =>
  !!c && (c.reject !== null ? c.reject !== '' : c.checked && c.qty !== null);

const REASON_LABELS: Record<CollectionRejectReason, string> = {
  spoiled: 'Spoiled or damaged',
  poor_quality: 'Poor quality',
  wrong_item: 'Wrong item',
  not_available: 'Seller does not have it',
};

/* One line at collection: weigh it and tick it, or refuse it with a reason. */
export function VerifyLine({
  item,
  check,
  onChange,
}: {
  item: OrderItem & { id: string };
  check: LineCheck;
  onChange: (next: LineCheck) => void;
}) {
  const { t } = useTranslation();
  const ordered = Number(item.qty) || 0;
  const { qty, checked, reject } = check;
  const refused = reject !== null;
  const changed = qty != null && qty !== ordered;

  return (
    <div className="verify-line">
      <div className="verify-line__info">
        <div className={`verify-line__name${refused ? ' verify-line__name--refused' : ''}`}>
          {item.name}
        </div>
        <div className="verify-line__ordered">
          {t('agent.verify.ordered', 'Ordered')}: {item.qty} {item.unit || ''}
        </div>
      </div>
      {refused ? null : (
        <div className="verify-line__entry">
          <input
            id={`vq-${item.id}`}
            type="number"
            inputMode="decimal"
            min={0}
            step="any"
            className={`verify-qty${changed ? ' verify-qty--changed' : ''}${
              qty == null ? ' verify-qty--empty' : ''
            }`}
            value={qty ?? ''}
            aria-label={`${t('agent.verify.received', 'Verified quantity')} · ${item.name}`}
            onFocus={(e) => e.currentTarget.select()}
            onChange={(e) => {
              const raw = e.target.value;
              const n = Number(raw);
              const next = raw === '' || !Number.isFinite(n) ? null : Math.max(0, n);
              // Typing a weight is the check itself.
              onChange({ qty: next, checked: next !== null, reject: null });
            }}
          />
          {item.unit ? <span className="verify-line__unit">{item.unit}</span> : null}
        </div>
      )}
      <div className="verify-line__actions">
        {refused ? (
          <select
            className="a-select"
            value={reject}
            aria-label={`${t('agent.reject.reason', 'Why are you rejecting it?')} · ${item.name}`}
            onChange={(e) =>
              onChange({ ...check, reject: e.target.value as CollectionRejectReason | '' })
            }
          >
            <option value="">{t('agent.reject.pick', 'Choose a reason')}</option>
            {COLLECTION_REJECT_REASONS.map((code) => (
              <option key={code} value={code}>
                {t(`agent.reject.${code}`, REASON_LABELS[code])}
              </option>
            ))}
          </select>
        ) : (
          <button
            type="button"
            className={`verify-check${checked ? ' on' : ''}`}
            aria-pressed={checked}
            aria-label={`${t('agent.verify.weighed', 'Weighed')} · ${item.name}`}
            disabled={qty === null}
            onClick={() => onChange({ ...check, checked: !checked })}
          >
            {checked ? '✓' : '○'} {t('agent.verify.weighed', 'Weighed')}
          </button>
        )}
        <button
          type="button"
          className="verify-check verify-check--reject"
          aria-label={`${
            refused ? t('agent.reject.undo', 'Undo') : t('agent.reject.cta', 'Reject')
          } · ${item.name}`}
          onClick={() => onChange({ ...check, reject: refused ? null : '' })}
        >
          {refused ? t('agent.reject.undo', 'Undo') : `✕ ${t('agent.reject.cta', 'Reject')}`}
        </button>
      </div>
      {!refused && qty != null && qty < ordered ? (
        <div className="verify-line__short">
          ⚠️ {t('agent.verify.shortWarn', 'Less than ordered — the seller is told.')}
        </div>
      ) : null}
    </div>
  );
}
