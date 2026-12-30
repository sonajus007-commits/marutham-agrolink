import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, it, expect, vi } from 'vitest';
import type { FieldContact } from '@marutham/lib';
import { FieldContacts } from './FieldContacts';

const seller: FieldContact = {
  kind: 'seller',
  name: 'Murugan S',
  phone: '+91 98765 43210',
  address: { village_town: 'Perumanadu', district: 'Pudukkottai' },
  lat: null,
  lng: null,
};

describe('FieldContacts', () => {
  it('gives the name, a dialable number and directions by address when there is no pin', () => {
    render(<FieldContacts contacts={{ sellers: [seller] }} />);
    expect(screen.getByText('Murugan S')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Call/ })).toHaveAttribute('href', 'tel:+919876543210');
    expect(screen.getByRole('link', { name: /Directions/ })).toHaveAttribute(
      'href',
      expect.stringContaining('destination=Perumanadu%2C%20Pudukkottai'),
    );
  });

  it('uses the pin when there is one', () => {
    render(
      <FieldContacts contacts={{ pickup: { ...seller, kind: 'vco', lat: 10.4, lng: 78.8 } }} />,
    );
    expect(screen.getByRole('link', { name: /Directions/ })).toHaveAttribute(
      'href',
      expect.stringContaining('destination=10.4,78.8'),
    );
  });

  it('offers no button it cannot honour', () => {
    render(
      <FieldContacts contacts={{ pickup: { ...seller, name: null, phone: null, address: {} } }} />,
    );
    expect(screen.getByText('Name not recorded')).toBeInTheDocument();
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('says so when the server could not load them, and stays quiet when none are needed', () => {
    const { container, rerender } = render(<FieldContacts contacts={null} />);
    expect(screen.getByText(/could not be loaded/)).toBeInTheDocument();
    rerender(<FieldContacts contacts={undefined} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('a tap on Call does not also open the order behind it', async () => {
    const open = vi.fn();
    render(
      <div onClick={open}>
        <FieldContacts contacts={{ sellers: [seller] }} />
      </div>,
    );
    const call = screen.getByRole('link', { name: /Call/ });
    call.addEventListener('click', (e) => e.preventDefault());
    await userEvent.click(call);
    expect(open).not.toHaveBeenCalled();
  });
});
