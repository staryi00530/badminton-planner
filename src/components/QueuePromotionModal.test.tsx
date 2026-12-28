// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueuePromotionModal } from './PlannerModals';

const prompt = {
  completedCourt: 1,
  firstGame: { slot: 2, court: 0, players: ['E', 'F', 'G', 'H'] },
  blockedPlayers: ['E'],
  lookaheadGame: { slot: 2, court: 1, players: ['I', 'J', 'K', 'L'] },
  replacements: [{ replacee: 'E', replacer: 'Mindy' }],
};

describe('QueuePromotionModal', () => {
  it('offers one-lookahead promotion or substitution when the next game is blocked', async () => {
    const user = userEvent.setup();
    const onUseLookahead = vi.fn();
    const onSubstitute = vi.fn();
    render(<QueuePromotionModal prompt={prompt} onUseLookahead={onUseLookahead} onSubstitute={onSubstitute} onCancel={vi.fn()} />);

    expect(screen.getByRole('heading', { name: 'Court 1 is ready' })).toBeInTheDocument();
    expect(screen.getByText(/still playing/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Use next playable game' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Substitute unavailable players' })).toBeInTheDocument();
    expect(screen.getByText(/Mindy/)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Use next playable game' }));
    expect(onUseLookahead).toHaveBeenCalledOnce();
  });

  it('sends the operator-selected substitute and physical court', async () => {
    const user = userEvent.setup();
    const onSubstitute = vi.fn();
    render(<QueuePromotionModal prompt={{ ...prompt, openCourts: [1, 3], replacementOptions: { E: ['Mindy', 'Sam'] } }}
      onUseLookahead={vi.fn()} onSubstitute={onSubstitute} onCancel={vi.fn()} />);

    await user.selectOptions(screen.getByLabelText('Substitute for E'), 'Sam');
    await user.selectOptions(screen.getByLabelText('Court number'), '3');
    await user.click(screen.getByRole('button', { name: 'Substitute unavailable players' }));
    expect(onSubstitute).toHaveBeenCalledWith([{ replacee: 'E', replacer: 'Sam' }], 3);
  });

  it('keeps the manual choices available if no reshuffle is playable', async () => {
    const user = userEvent.setup();
    const apply = vi.fn();
    render(<QueuePromotionModal prompt={{ ...prompt, skipped: 1 }} onPreview={() => []} onConfirmPreview={apply}
      onUseLookahead={vi.fn()} onSubstitute={vi.fn()} onCancel={vi.fn()} onLeaveOpen={vi.fn()} />);
    const button = screen.getByRole('button', { name: 'Reshuffle next games' });
    expect(button).not.toHaveTextContent('Recommended');
    await user.click(button);
    expect(screen.getByRole('status')).toHaveTextContent('No playable reshuffle');
    expect(screen.getByText('Leave court open')).toBeEnabled();
    expect(apply).not.toHaveBeenCalled();
  });

  it('only offers substitution when there is no playable one-game lookahead', () => {
    render(<QueuePromotionModal prompt={{ ...prompt, lookaheadGame: null }} onUseLookahead={vi.fn()} onSubstitute={vi.fn()} onCancel={vi.fn()} />);

    expect(screen.queryByRole('button', { name: 'Use next playable game' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Substitute unavailable players' })).toBeInTheDocument();
  });
});
