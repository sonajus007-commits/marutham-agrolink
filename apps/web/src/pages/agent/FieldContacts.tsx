import { useTranslation } from 'react-i18next';
import {
  directionsUrl,
  resolveAddress,
  type FieldContact,
  type OrderContacts,
} from '@marutham/lib';

/* Who to collect from (or hand to) and where, with one-tap call and directions. The
 * server decides which of these a person gets (backend/utils/fieldContacts), so this only
 * draws what arrived: a VCO gets the seller, an agent gets whoever holds the parcel. */
export function FieldContacts({
  contacts,
  card = false,
}: {
  contacts: OrderContacts | null | undefined;
  /** In a sheet each contact is its own card; in a list it sits inside the order's card. */
  card?: boolean;
}) {
  const { t } = useTranslation();
  if (contacts === undefined) return null;
  if (contacts === null) {
    return (
      <div className={card ? 'a-card field-contact__none' : 'field-contact field-contact__none'}>
        ⚠{' '}
        {t(
          'agent.contact.failed',
          'Contact details could not be loaded. They will be tried again shortly.',
        )}
      </div>
    );
  }

  const rows: { key: string; title: string; contact: FieldContact }[] = [
    ...(contacts.sellers ?? []).map((contact, i) => ({
      key: `seller-${i}`,
      title: `🌾 ${t('agent.contact.seller', 'Collect from seller')}`,
      contact,
    })),
    ...(contacts.pickup
      ? [
          {
            key: 'pickup',
            title:
              contacts.pickup.kind === 'hub'
                ? `🏭 ${t('agent.contact.hub', 'Collect at hub')}`
                : `📦 ${t('agent.contact.vco', 'Collect from VCO')}`,
            contact: contacts.pickup,
          },
        ]
      : []),
    ...(contacts.drop_hub
      ? [
          {
            key: 'drop',
            title: `🏭 ${t('agent.contact.dropHub', 'Hand over at hub')}`,
            contact: contacts.drop_hub,
          },
        ]
      : []),
  ];

  return (
    <>
      {rows.map((r) => (
        <ContactRow key={r.key} title={r.title} contact={r.contact} card={card} />
      ))}
    </>
  );
}

function ContactRow({
  title,
  contact,
  card,
}: {
  title: string;
  contact: FieldContact;
  card: boolean;
}) {
  const { t } = useTranslation();
  const address = resolveAddress(contact.address);
  const nav = directionsUrl(contact.lat, contact.lng, address);
  const name = contact.name || t('agent.contact.noName', 'Name not recorded');

  return (
    <div className={card ? 'a-card' : 'field-contact'}>
      <div className="field-contact__title">{title}</div>
      <div className="field-contact__name">{name}</div>
      {address ? <div className="delv-card__addr">{address}</div> : null}
      {/* The queue card itself opens the order, so a tap on a link must stop here. */}
      <div
        className="contact-row"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => e.stopPropagation()}
      >
        {contact.phone ? (
          <a
            className="call-link field-contact__link"
            href={`tel:${contact.phone.replace(/\s+/g, '')}`}
            aria-label={`${t('agent.contact.call', 'Call')} ${name}`}
          >
            📞 {t('agent.contact.call', 'Call')}
          </a>
        ) : null}
        {nav ? (
          <a
            className="nav-link field-contact__link"
            href={nav}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={`${t('agent.contact.directions', 'Directions')} ${name}`}
          >
            🧭 {t('agent.contact.directions', 'Directions')}
          </a>
        ) : null}
      </div>
    </div>
  );
}
