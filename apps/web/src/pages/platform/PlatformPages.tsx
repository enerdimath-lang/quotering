import {
  okResponseSchema,
  platformPhoneNumberListSchema,
  platformTenantPageSchema,
  platformUserPageSchema,
} from '@quotering/shared';
import {
  Alert,
  Badge,
  Button,
  Card,
  ConfirmButton,
  EmptyState,
  ErrorState,
  LoadingState,
  PageHeader,
  Table,
  TextField,
} from '@quotering/ui';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import type { z } from 'zod';
import { apiRequest } from '../../lib/api';
import { errorMessage, formValues } from '../../lib/forms';
import { formatDate } from '../../lib/format';
import { useSession } from '../../lib/session';

function usePlatformList<T extends z.ZodType<{ nextCursor: string | null }>>(
  resource: 'tenants' | 'users',
  schema: T,
  search: string,
) {
  return useInfiniteQuery({
    queryKey: ['platform', resource, search],
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) => {
      const params = new URLSearchParams({ limit: '25' });
      if (search) params.set('q', search);
      if (pageParam) params.set('cursor', pageParam);
      return apiRequest(`/api/v1/platform/${resource}?${params.toString()}`, { schema, signal });
    },
    getNextPageParam: (last: z.infer<T>) => last.nextCursor,
  });
}

function SearchForm({ label, onSearch }: { label: string; onSearch: (value: string) => void }) {
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    onSearch((formValues(event.currentTarget).q ?? '').trim());
  };
  return (
    <form className="qr-form qr-form--inline" role="search" onSubmit={submit}>
      <TextField label={label} name="q" type="search" autoComplete="off" />
      <Button type="submit">Search</Button>
    </form>
  );
}

export function PlatformTenantsPage() {
  const queryClient = useQueryClient();
  const [search, setSearch] = useState('');
  const [suspending, setSuspending] = useState<string | null>(null);
  const list = usePlatformList('tenants', platformTenantPageSchema, search);
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['platform', 'tenants'] });

  const suspend = useMutation({
    mutationFn: (input: { id: string; reason: string }) =>
      apiRequest(`/api/v1/platform/tenants/${input.id}/suspend`, {
        method: 'POST',
        body: { reason: input.reason },
        schema: okResponseSchema,
      }),
    onSuccess: () => {
      setSuspending(null);
      return refresh();
    },
  });
  const reactivate = useMutation({
    mutationFn: (id: string) =>
      apiRequest(`/api/v1/platform/tenants/${id}/reactivate`, {
        method: 'POST',
        schema: okResponseSchema,
      }),
    onSettled: refresh,
  });
  const items = list.data?.pages.flatMap((page) => page.items) ?? [];
  const error = suspend.error ?? reactivate.error;

  return (
    <div className="qr-stack">
      <PageHeader
        title="Businesses"
        description="Every business account on the platform. Actions here are recorded."
      />
      <Card>
        <div className="qr-stack">
          <SearchForm label="Search by business name" onSearch={setSearch} />
          {error ? <Alert tone="danger">{errorMessage(error)}</Alert> : null}
          {list.isPending ? (
            <LoadingState label="Loading businesses" />
          ) : list.isError ? (
            <ErrorState
              title="Businesses could not be loaded"
              action={<Button onClick={() => void list.refetch()}>Try again</Button>}
            />
          ) : items.length === 0 ? (
            <EmptyState title="No businesses match" />
          ) : (
            <Table
              caption="Businesses"
              columns={['Business', 'Status', 'Members', 'Created', 'Actions']}
            >
              {items.map((tenant) => (
                <tr key={tenant.id}>
                  <td>
                    {tenant.name}
                    <div className="qr-muted">{tenant.slug}</div>
                  </td>
                  <td>
                    {tenant.status === 'active' ? (
                      <Badge tone="success">Active</Badge>
                    ) : (
                      <>
                        <Badge tone="danger">Suspended</Badge>
                        <div className="qr-muted">{tenant.suspendedReason}</div>
                      </>
                    )}
                  </td>
                  <td>{tenant.memberCount}</td>
                  <td>{formatDate(tenant.createdAt)}</td>
                  <td>
                    {tenant.status === 'suspended' ? (
                      <ConfirmButton
                        label={`Reactivate ${tenant.name}`}
                        question={`Reactivate ${tenant.name}?`}
                        confirmLabel="Reactivate"
                        variant="primary"
                        loading={reactivate.isPending && reactivate.variables === tenant.id}
                        onConfirm={() => reactivate.mutate(tenant.id)}
                      >
                        Reactivate
                      </ConfirmButton>
                    ) : suspending === tenant.id ? (
                      <form
                        className="qr-form"
                        aria-label={`Suspend ${tenant.name}`}
                        onSubmit={(event) => {
                          event.preventDefault();
                          suspend.mutate({
                            id: tenant.id,
                            reason: formValues(event.currentTarget).reason ?? '',
                          });
                        }}
                      >
                        <TextField
                          label="Reason for suspending"
                          name="reason"
                          required
                          minLength={3}
                          autoFocus
                        />
                        <span className="qr-row">
                          <Button size="sm" onClick={() => setSuspending(null)}>
                            Cancel
                          </Button>
                          <Button
                            size="sm"
                            type="submit"
                            variant="danger"
                            loading={suspend.isPending}
                          >
                            Suspend
                          </Button>
                        </span>
                      </form>
                    ) : (
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => setSuspending(tenant.id)}
                        aria-label={`Suspend ${tenant.name}`}
                      >
                        Suspend
                      </Button>
                    )}
                  </td>
                </tr>
              ))}
            </Table>
          )}
          {list.hasNextPage ? (
            <div>
              <Button loading={list.isFetchingNextPage} onClick={() => void list.fetchNextPage()}>
                Show more
              </Button>
            </div>
          ) : null}
        </div>
      </Card>
    </div>
  );
}

/** Numbers businesses added. None takes calls or texts before someone here has confirmed it. */
export function PlatformNumbersPage() {
  const queryClient = useQueryClient();
  const waiting = useQuery({
    queryKey: ['platform', 'numbers'],
    queryFn: ({ signal }) =>
      apiRequest('/api/v1/platform/phone-numbers', {
        schema: platformPhoneNumberListSchema,
        signal,
      }),
  });
  const decide = useMutation({
    mutationFn: (input: { id: string; decision: 'approve' | 'reject' }) =>
      apiRequest(`/api/v1/platform/phone-numbers/${input.id}/${input.decision}`, {
        method: 'POST',
        schema: okResponseSchema,
      }),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['platform', 'numbers'] }),
  });
  return (
    <div className="qr-stack">
      <PageHeader
        title="Phone numbers"
        description="Numbers waiting for approval. Approve one only when you know it was bought for that business."
      />
      <Card>
        <div className="qr-stack">
          {decide.isError ? <Alert tone="danger">{errorMessage(decide.error)}</Alert> : null}
          {waiting.isPending ? (
            <LoadingState label="Loading numbers" />
          ) : waiting.isError ? (
            <ErrorState
              title="Numbers could not be loaded"
              action={<Button onClick={() => void waiting.refetch()}>Try again</Button>}
            />
          ) : waiting.data.items.length === 0 ? (
            <EmptyState title="No numbers are waiting" />
          ) : (
            <Table
              caption="Numbers waiting for approval"
              columns={['Number', 'Business', 'Calls ring', 'Added', 'Actions']}
            >
              {waiting.data.items.map((item) => (
                <tr key={item.id}>
                  <td>{item.number}</td>
                  <td>{item.tenantName}</td>
                  <td>{item.forwardTo ?? 'Nobody'}</td>
                  <td>{formatDate(item.createdAt)}</td>
                  <td>
                    <span className="qr-row">
                      <ConfirmButton
                        label={`Approve ${item.number}`}
                        question={`Let ${item.tenantName} use ${item.number}?`}
                        confirmLabel="Approve"
                        variant="primary"
                        loading={decide.isPending && decide.variables.id === item.id}
                        onConfirm={() => decide.mutate({ id: item.id, decision: 'approve' })}
                      >
                        Approve
                      </ConfirmButton>
                      <ConfirmButton
                        label={`Reject ${item.number}`}
                        question={`Take ${item.number} away from ${item.tenantName}?`}
                        confirmLabel="Reject"
                        loading={decide.isPending && decide.variables.id === item.id}
                        onConfirm={() => decide.mutate({ id: item.id, decision: 'reject' })}
                      >
                        Reject
                      </ConfirmButton>
                    </span>
                  </td>
                </tr>
              ))}
            </Table>
          )}
        </div>
      </Card>
    </div>
  );
}

export function PlatformUsersPage() {
  const { me } = useSession();
  const queryClient = useQueryClient();
  const [search, setSearch] = useState('');
  const list = usePlatformList('users', platformUserPageSchema, search);
  const setStatus = useMutation({
    mutationFn: (input: { id: string; action: 'disable' | 'enable' | 'reset-two-step' }) =>
      apiRequest(`/api/v1/platform/users/${input.id}/${input.action}`, {
        method: 'POST',
        schema: okResponseSchema,
      }),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['platform', 'users'] }),
  });
  const items = list.data?.pages.flatMap((page) => page.items) ?? [];

  return (
    <div className="qr-stack">
      <PageHeader
        title="Users"
        description="Every person with a QuoteRing account. Actions here are recorded."
      />
      <Card>
        <div className="qr-stack">
          <SearchForm label="Search by name or email" onSearch={setSearch} />
          {setStatus.isError ? <Alert tone="danger">{errorMessage(setStatus.error)}</Alert> : null}
          {list.isPending ? (
            <LoadingState label="Loading users" />
          ) : list.isError ? (
            <ErrorState
              title="Users could not be loaded"
              action={<Button onClick={() => void list.refetch()}>Try again</Button>}
            />
          ) : items.length === 0 ? (
            <EmptyState title="No users match" />
          ) : (
            <Table
              caption="Users"
              columns={['Name', 'Email', 'Status', 'Businesses', 'Joined', 'Actions']}
            >
              {items.map((user) => {
                const busy = setStatus.isPending && setStatus.variables.id === user.id;
                return (
                  <tr key={user.id}>
                    <td>
                      {user.name}{' '}
                      {user.isPlatformAdmin ? <Badge tone="info">Platform admin</Badge> : null}
                    </td>
                    <td>{user.email}</td>
                    <td>
                      {user.status === 'active' ? (
                        <Badge tone="success">Active</Badge>
                      ) : (
                        <Badge tone="danger">Disabled</Badge>
                      )}
                    </td>
                    <td>{user.tenantCount}</td>
                    <td>{formatDate(user.createdAt)}</td>
                    <td>
                      {user.mfaEnabled && !user.isPlatformAdmin ? (
                        <ConfirmButton
                          label={`Reset two-step sign-in for ${user.name}`}
                          question={`Turn off two-step sign-in for ${user.name}? Make sure it is really them asking. They are signed out everywhere and told by email.`}
                          confirmLabel="Turn off"
                          loading={busy && setStatus.variables.action === 'reset-two-step'}
                          onConfirm={() =>
                            setStatus.mutate({ id: user.id, action: 'reset-two-step' })
                          }
                        >
                          Reset two-step sign-in
                        </ConfirmButton>
                      ) : null}
                      {user.id === me.user.id ? (
                        <span className="qr-muted">None</span>
                      ) : user.status === 'active' ? (
                        <ConfirmButton
                          label={`Disable ${user.name}`}
                          question={`Disable ${user.name}? They are signed out everywhere.`}
                          confirmLabel="Disable"
                          loading={busy}
                          onConfirm={() => setStatus.mutate({ id: user.id, action: 'disable' })}
                        >
                          Disable
                        </ConfirmButton>
                      ) : (
                        <Button
                          size="sm"
                          variant="ghost"
                          loading={busy}
                          onClick={() => setStatus.mutate({ id: user.id, action: 'enable' })}

                          aria-label={`Enable ${user.name}`}
                        >
                          Enable
                        </Button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </Table>
          )}
          {list.hasNextPage ? (
            <div>
              <Button loading={list.isFetchingNextPage} onClick={() => void list.fetchNextPage()}>
                Show more
              </Button>
            </div>
          ) : null}
        </div>
      </Card>
    </div>
  );
}
