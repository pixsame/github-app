import type { Context } from 'probot';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../index.js';
import { createTestProbot, testEnv } from '../test-utils.js';
import { handleMarketplacePurchase } from './marketplace-purchase.js';

const payload = {
  action: 'purchased',
  effective_date: '2026-12-24T00:00:00+00:00',
  sender: { login: 'octocat' },
  marketplace_purchase: {
    account: { login: 'acme', type: 'Organization', id: 42 },
    plan: { name: 'Free', id: 7 },
  },
};

describe('handleMarketplacePurchase', () => {
  it('logs one structured line with the fields the publisher needs', () => {
    const info = vi.fn();
    handleMarketplacePurchase({
      payload,
      log: { info },
    } as unknown as Context<'marketplace_purchase'>);
    expect(info).toHaveBeenCalledOnce();
    expect(info).toHaveBeenCalledWith(
      {
        event: 'marketplace_purchase',
        action: 'purchased',
        accountLogin: 'acme',
        accountType: 'Organization',
        accountId: 42,
        planName: 'Free',
        planId: 7,
        effectiveDate: '2026-12-24T00:00:00+00:00',
        senderLogin: 'octocat',
      },
      'marketplace_purchase purchased',
    );
  });

  it('is registered on the app and accepts a delivery', async () => {
    const probot = await createTestProbot(createApp({ env: await testEnv() }));
    await expect(
      probot.receive({
        id: '1',
        name: 'marketplace_purchase',
        payload,
      } as never),
    ).resolves.toBeUndefined();
  });
});
