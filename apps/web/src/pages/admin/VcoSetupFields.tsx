import { useEffect, useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button, FIELD_LABEL_CLASS, Input, Select } from '@marutham/ui';
import { api, type Hub, type ServiceArea } from '@marutham/api-client';

export const villagesOf = (areas: ServiceArea[] | null | undefined, flat?: string[] | null) => [
  ...new Set([...(areas || []).flatMap((a) => a.villages || []), ...(flat || [])]),
];

/** The edited village list as service areas: known villages keep their taluk, new ones
 *  take the hub's. */
export function areasFrom(
  villages: string[],
  before: ServiceArea[] | null | undefined,
  hubTaluk: string,
): ServiceArea[] {
  const out = new Map<string, string[]>();
  villages.forEach((v) => {
    const taluk = (before || []).find((a) => (a.villages || []).includes(v))?.taluk || hubTaluk;
    out.set(taluk, [...(out.get(taluk) || []), v]);
  });
  return [...out].map(([taluk, list]) => ({ taluk, villages: list }));
}

/* Where a VCO works: their hub and the villages they collect from (VCO-07). Both are needed
 * before orders and alerts can be addressed to them. Only taluk hubs that are switched on
 * are offered, because no order ever enters through a main hub. */
export function VcoSetupFields({
  state,
  district,
  homeTaluk,
  hub,
  villages,
  onHub,
  onVillages,
}: {
  state?: string;
  district: string;
  /** With no hub chosen yet, the first one in this taluk is picked. */
  homeTaluk?: string;
  hub: string;
  villages: string[];
  onHub: (id: string, taluk: string) => void;
  onVillages: (villages: string[]) => void;
}) {
  const { t } = useTranslation();
  const listId = useId();
  const [hubs, setHubs] = useState<Hub[] | null>(null);
  const [known, setKnown] = useState<string[]>([]);
  const [text, setText] = useState('');

  useEffect(() => {
    if (!district) return;
    let active = true;
    setHubs(null);
    api
      .getHubs(district, state)
      .then((r) => {
        if (!active) return;
        const list = (r.hubs || []).filter((h) => h.hub_type === 'taluk' && h.is_active !== false);
        setHubs(list);
        const current = list.find((h) => h.id === hub);
        const pick = current || (!hub && homeTaluk && list.find((h) => h.taluk === homeTaluk));
        if (pick) onHub(pick.id, pick.taluk || '');
      })
      .catch(() => active && setHubs([]));
    return () => {
      active = false;
    };
    // Once per district: choosing a hub must not reload the list.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [district, state]);

  const taluk = hubs?.find((h) => h.id === hub)?.taluk || '';
  useEffect(() => {
    if (!state || !district || !taluk) return;
    let active = true;
    api
      .villageSuggestions(state, district, taluk)
      .then((r) => active && setKnown(r.villages || []))
      .catch(() => active && setKnown([]));
    return () => {
      active = false;
    };
  }, [state, district, taluk]);

  function add() {
    const v = text.trim();
    if (v && !villages.some((x) => x.toLowerCase() === v.toLowerCase())) {
      // Spelled the way sellers already have it, when it is one of theirs.
      onVillages([...villages, known.find((k) => k.toLowerCase() === v.toLowerCase()) || v]);
    }
    setText('');
  }

  return (
    <div className="flex flex-col gap-3">
      <label>
        <span className={FIELD_LABEL_CLASS}>{t('admin.vco.hub', 'Hub')}</span>
        <Select
          value={hubs?.some((h) => h.id === hub) ? hub : ''}
          onChange={(e) =>
            onHub(e.target.value, hubs?.find((h) => h.id === e.target.value)?.taluk || '')
          }
        >
          <option value="">{t('admin.vco.pickHub', '— Choose a hub —')}</option>
          {(hubs || []).map((h) => (
            <option key={h.id} value={h.id}>
              {h.name}
              {h.taluk ? ` · ${h.taluk}` : ''}
            </option>
          ))}
        </Select>
        {hubs && !hubs.length ? (
          <span className="text-2xs text-danger">
            {t('admin.vco.noHubs', 'No hub found in this district. Create one on the Hubs page.')}
          </span>
        ) : null}
      </label>

      <div>
        <span className={FIELD_LABEL_CLASS}>
          {t('admin.vco.villages', 'Villages they collect from')}
        </span>
        <div className="my-1.5 flex flex-wrap gap-1.5">
          {villages.map((v) => (
            <button
              key={v}
              type="button"
              onClick={() => onVillages(villages.filter((x) => x !== v))}
              aria-label={t('agent.profile.removeVillage', 'Remove {{name}}', { name: v })}
              className="cursor-pointer appearance-none rounded-pill border border-border-subtle bg-success-bg px-3 py-1.5 font-sans text-sm font-semibold text-primary"
            >
              {v} ✕
            </button>
          ))}
        </div>
        <div className="flex gap-2">
          <Input
            list={listId}
            value={text}
            aria-label={t('agent.cover.addVillage', 'Add a village/town')}
            placeholder={t('agent.cover.addVillage', 'Add a village/town')}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                add();
              }
            }}
          />
          <datalist id={listId}>
            {known.map((v) => (
              <option key={v} value={v} />
            ))}
          </datalist>
          <Button variant="ghost" onClick={add} disabled={!text.trim()}>
            {t('consumer.addr.add', 'Add')}
          </Button>
        </div>
        <p className="mt-1 text-2xs text-fg-muted">
          {t(
            'admin.vco.hint',
            'Orders from these villages and this hub go on their list, and they get the alerts.',
          )}
        </p>
      </div>
    </div>
  );
}
