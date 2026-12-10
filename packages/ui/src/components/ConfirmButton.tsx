import { useState, type ReactNode } from 'react';
import { Button, type ButtonVariant } from './Button';

export interface ConfirmButtonProps {
  /** The button that starts the action. */
  children: ReactNode;
  /** Full name of the action for assistive technology, for example "Remove Sam". */
  label?: string | undefined;
  /** The question asked before anything happens, for example "Remove Sam from the team?". */
  question: string;
  confirmLabel: string;
  onConfirm: () => void;
  loading?: boolean;
  variant?: ButtonVariant;
}

/**
 * A two-step button for actions that are hard to undo. The first press only asks; nothing happens
 * until the person confirms. Focus moves to the safe choice.
 */
export function ConfirmButton({
  children,
  label,
  question,
  confirmLabel,
  onConfirm,
  loading = false,
  variant = 'danger',
}: ConfirmButtonProps) {
  const [asking, setAsking] = useState(false);
  if (!asking && !loading) {
    return (
      <Button size="sm" variant="ghost" aria-label={label} onClick={() => setAsking(true)}>
        {children}
      </Button>
    );
  }
  return (
    <span className="qr-confirm" role="group" aria-label={question}>
      <span className="qr-confirm__question">{question}</span>
      <Button size="sm" autoFocus onClick={() => setAsking(false)}>
        Cancel
      </Button>
      <Button
        size="sm"
        variant={variant}
        loading={loading}
        onClick={() => {
          setAsking(false);
          onConfirm();
        }}
      >
        {confirmLabel}
      </Button>
    </span>
  );
}
