// What gate staff read out when a booking exists but doesn't get anyone in.
const NO_ENTRY: Record<string, string> = {
  pending: 'This booking hasn’t been paid for yet, so it isn’t a ticket. If they say they’ve paid, check again in a minute.',
  failed: 'This booking was never paid for, so it isn’t a ticket.',
  refund_pending: 'This booking was cancelled and the money is on its way back. It can’t be used for entry.',
  refunded: 'This booking was refunded. It can’t be used for entry.',
};

export const noEntryText = (paymentStatus: string): string => NO_ENTRY[paymentStatus] ?? 'This booking can’t be used for entry.';
