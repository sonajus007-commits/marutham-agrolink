import { useState } from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { VcoSetupFields, areasFrom } from './VcoSetupFields';

vi.mock('@marutham/api-client', () => ({
  api: {
    getHubs: () =>
      Promise.resolve({
        hubs: [
          { id: 'm', name: 'Main', hub_type: 'main', taluk: null, is_active: true },
          { id: 'off', name: 'Closed', hub_type: 'taluk', taluk: 'Alangudi', is_active: false },
          { id: 'h1', name: 'Alangudi Hub', hub_type: 'taluk', taluk: 'Alangudi', is_active: true },
        ],
      }),
    villageSuggestions: () => Promise.resolve({ villages: ['Keeranur'] }),
  },
}));

function Harness({ onHub }: { onHub: (id: string, taluk: string) => void }) {
  const [hub, setHub] = useState('');
  const [villages, setVillages] = useState(['Alangudi']);
  return (
    <VcoSetupFields
      state="Tamil Nadu"
      district="Pudukkottai"
      homeTaluk="Alangudi"
      hub={hub}
      villages={villages}
      onHub={(id, taluk) => {
        setHub(id);
        onHub(id, taluk);
      }}
      onVillages={setVillages}
    />
  );
}

describe('VcoSetupFields', () => {
  it('offers only working taluk hubs, picks the home one, and edits villages', async () => {
    const onHub = vi.fn();
    render(<Harness onHub={onHub} />);
    await waitFor(() => expect(onHub).toHaveBeenCalledWith('h1', 'Alangudi'));
    expect(screen.getAllByRole('option', { hidden: false }).map((o) => o.textContent)).toEqual(
      expect.not.arrayContaining(['Main', 'Closed · Alangudi']),
    );
    await userEvent.type(screen.getByLabelText('Add a village/town'), 'keeranur{Enter}');
    expect(screen.getByRole('button', { name: 'Remove Keeranur' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Remove Alangudi' }));
    expect(screen.queryByRole('button', { name: 'Remove Alangudi' })).not.toBeInTheDocument();
  });

  it('keeps the taluk of a village that was already saved', () => {
    expect(areasFrom(['A', 'B'], [{ taluk: 'T1', villages: ['A'] }], 'T2')).toEqual([
      { taluk: 'T1', villages: ['A'] },
      { taluk: 'T2', villages: ['B'] },
    ]);
  });
});
