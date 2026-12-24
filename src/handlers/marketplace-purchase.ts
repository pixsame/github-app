import type { Context } from 'probot';

/**
 * `marketplace_purchase` (purchased, changed, cancelled, pending_change,
 * pending_change_cancelled): GitHub requires every Marketplace app, free ones
 * included, to receive it. Nothing is stored; one structured log line tells
 * the publisher who bought, changed or cancelled which plan. The payload holds
 * no tokens, and none is logged.
 */
export const handleMarketplacePurchase = (
  context: Context<'marketplace_purchase'>,
): void => {
  const { payload, log } = context;
  const purchase = payload.marketplace_purchase;
  log.info(
    {
      event: 'marketplace_purchase',
      action: payload.action,
      accountLogin: purchase.account.login,
      accountType: purchase.account.type,
      accountId: purchase.account.id,
      planName: purchase.plan.name,
      planId: purchase.plan.id,
      effectiveDate: payload.effective_date,
      senderLogin: payload.sender.login,
    },
    `marketplace_purchase ${payload.action}`,
  );
};
