import { Alert, ConfirmButton } from '@quotering/ui';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { z } from 'zod';
import { apiRequest } from '../../lib/api';
import { errorMessage } from '../../lib/forms';
import { useTenantApi } from '../../lib/tenantApi';

const summarySchema = z.object({
  contacts: z.number(),
  identities: z.number(),
  messages: z.number(),
  files: z.number(),
});

/** Removes a customer's personal data at their request. It cannot be undone. */
export function DeleteCustomerData({ contactId }: { contactId: string }) {
  const { base, key } = useTenantApi();
  const queryClient = useQueryClient();
  const remove = useMutation({
    mutationFn: () =>
      apiRequest(`${base}/contacts/${contactId}`, { method: 'DELETE', schema: summarySchema }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: key() }),
  });

  return (
    <div className="qr-stack">
      {remove.isError ? <Alert tone="danger">{errorMessage(remove.error)}</Alert> : null}
      {remove.data ? (
        <p role="status">
          The customer&apos;s personal data was removed: {remove.data.identities} phone numbers and
          email addresses, {remove.data.messages} messages and {remove.data.files} files. Amounts of
          quotes and payments are kept for the accounts.
        </p>
      ) : (
        <ConfirmButton
          label="Remove this customer's personal data"
          question="Remove this customer's name, numbers, messages, notes and photos for good? Quotes and payments keep their amounts. This cannot be undone."
          confirmLabel="Remove for good"
          variant="danger"
          loading={remove.isPending}
          onConfirm={() => remove.mutate()}
        >
          Remove personal data
        </ConfirmButton>
      )}
    </div>
  );
}
