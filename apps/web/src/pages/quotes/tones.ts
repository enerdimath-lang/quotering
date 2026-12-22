import type { QuoteStatus } from '@quotering/shared';
import type { Tone } from '@quotering/ui';

export const QUOTE_TONES: Record<QuoteStatus, Tone> = {
  draft: 'neutral',
  pending_approval: 'warning',
  approved: 'info',
  sent: 'info',
  accepted: 'success',
  rejected: 'danger',
  expired: 'neutral',
};
