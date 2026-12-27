import { MessageFlags, type Interaction } from 'discord.js';
import { describe, expect, it, vi } from 'vitest';
import { sendInteractionError } from '../src/discord/client.js';
import { createLogger } from '../src/logger.js';

describe('sendInteractionError ephemeral error handling', () => {
  it('deletes deferred public placeholder and sends ephemeral followUp for slash commands', async () => {
    const order: string[] = [];
    const deleteReply = vi.fn(async () => {
      order.push('deleteReply');
    });
    const followUp = vi.fn(async (payload: unknown) => {
      order.push('followUp');
      return payload;
    });
    const editReply = vi.fn();

    const fakeInteraction = {
      id: 'int-1',
      deferred: true,
      replied: false,
      isRepliable: () => true,
      isChatInputCommand: () => true,
      isMessageContextMenuCommand: () => false,
      deleteReply,
      followUp,
      editReply,
      reply: vi.fn(),
    } as unknown as Interaction;

    await sendInteractionError(
      fakeInteraction,
      'YouTube took too long to respond. Please try again.',
      createLogger('fatal'),
    );

    expect(order).toEqual(['deleteReply', 'followUp']);
    expect(followUp).toHaveBeenCalledWith({
      content: 'YouTube took too long to respond. Please try again.',
      flags: MessageFlags.Ephemeral,
    });
    expect(editReply).not.toHaveBeenCalled();
  });

  it('falls back to editReply if deleteReply fails on a deferred command', async () => {
    const editReply = vi.fn(async () => undefined);
    const fakeInteraction = {
      id: 'int-2',
      deferred: true,
      replied: false,
      isRepliable: () => true,
      isChatInputCommand: () => true,
      isMessageContextMenuCommand: () => false,
      deleteReply: vi.fn(async () => {
        throw new Error('missing permissions');
      }),
      followUp: vi.fn(),
      editReply,
      reply: vi.fn(),
    } as unknown as Interaction;

    await sendInteractionError(
      fakeInteraction,
      'Spotify took too long to respond. Please try again.',
      createLogger('fatal'),
    );

    expect(editReply).toHaveBeenCalledWith({
      content: 'Spotify took too long to respond. Please try again.',
      embeds: [],
      components: [],
    });
  });
});
