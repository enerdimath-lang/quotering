import type { AppointmentStatus, SyncStatus } from '@quotering/shared';
import type { Tone } from '@quotering/ui';

/** Today's date on this device, as `YYYY-MM-DD`. */
export function todayLocal(now = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/** A visit's time as the business's clock shows it, whatever zone this device is in. */
export function formatVisit(iso: string, timeZone: string): string {
  return new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(new Date(iso));
}

export function formatTime(iso: string, timeZone: string): string {
  return new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour: 'numeric',
    minute: '2-digit',
  }).format(new Date(iso));
}

export const STATUS_TONES: Record<AppointmentStatus, Tone> = {
  pending_approval: 'warning',
  scheduled: 'info',
  completed: 'success',
  cancelled: 'neutral',
  no_show: 'danger',
};

export const SYNC_TONES: Record<SyncStatus, Tone> = {
  not_needed: 'neutral',
  pending: 'warning',
  synced: 'success',
  failed: 'danger',
};
