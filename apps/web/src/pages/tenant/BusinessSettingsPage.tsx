import { tenantSchema } from '@quotering/shared';
import {
  Alert,
  Button,
  Card,
  ErrorState,
  LoadingState,
  PageHeader,
  TextField,
} from '@quotering/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { FormEvent } from 'react';
import { apiRequest } from '../../lib/api';
import { errorMessage, fieldErrors, formValues } from '../../lib/forms';
import { can, ME_KEY, NoAccess, useTenant } from '../../lib/session';

export function BusinessSettingsPage() {
  const { membership } = useTenant();
  const queryClient = useQueryClient();
  const path = `/api/v1/t/${membership.tenantId}`;
  const key = ['tenant', membership.tenantId, 'details'];
  const allowed = can(membership, 'tenant:update');

  const tenant = useQuery({
    queryKey: key,
    enabled: allowed,
    queryFn: ({ signal }) => apiRequest(path, { schema: tenantSchema, signal }),
  });
  const save = useMutation({
    mutationFn: (body: Record<string, string>) =>
      apiRequest(path, { method: 'PATCH', body, schema: tenantSchema }),
    onSuccess: (data) => {
      queryClient.setQueryData(key, data);
      // The business name also appears in the navigation.
      return queryClient.invalidateQueries({ queryKey: ME_KEY });
    },
  });

  if (!allowed) return <NoAccess />;
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    save.mutate(formValues(event.currentTarget));
  };

  return (
    <div className="qr-stack">
      <PageHeader title="Business settings" description="Details of this business account." />
      {tenant.isPending ? (
        <LoadingState label="Loading settings" />
      ) : tenant.isError ? (
        <ErrorState
          title="Settings could not be loaded"
          action={<Button onClick={() => void tenant.refetch()}>Try again</Button>}
        />
      ) : (
        <Card title="Business details">
          <form className="qr-form" onSubmit={submit} noValidate>
            {save.isError ? <Alert tone="danger">{errorMessage(save.error)}</Alert> : null}
            {save.isSuccess ? <Alert tone="success">Saved.</Alert> : null}
            <TextField
              label="Business name"
              name="name"
              defaultValue={tenant.data.name}
              autoComplete="organization"
              required
              error={fieldErrors(save.error).name}
            />
            <div>
              <Button type="submit" variant="primary" loading={save.isPending}>
                Save changes
              </Button>
            </div>
          </form>
        </Card>
      )}
    </div>
  );
}
