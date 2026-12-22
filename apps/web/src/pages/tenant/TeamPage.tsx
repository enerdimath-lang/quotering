import {
  invitationListSchema,
  invitationSchema,
  manageableRoles,
  memberListSchema,
  memberSchema,
  okResponseSchema,
  ROLE_LABELS,
  type Member,
  type TenantRole,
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
  SelectField,
  Table,
  TextField,
} from '@quotering/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, type FormEvent } from 'react';
import { apiRequest } from '../../lib/api';
import { errorMessage, fieldErrors, formValues } from '../../lib/forms';
import { formatDate } from '../../lib/format';
import { can, NoAccess, useTenant } from '../../lib/session';

const roleOptions = (roles: readonly TenantRole[]) =>
  roles.map((role) => ({ value: role, label: ROLE_LABELS[role] }));

export function TeamPage() {
  const { me, membership } = useTenant();
  const queryClient = useQueryClient();
  const base = `/api/v1/t/${membership.tenantId}`;
  const canManage = can(membership, 'members:manage');
  const assignable = manageableRoles(membership.role);
  const membersKey = ['tenant', membership.tenantId, 'members'];
  const invitationsKey = ['tenant', membership.tenantId, 'invitations'];

  const members = useQuery({
    queryKey: membersKey,
    enabled: can(membership, 'members:read'),
    queryFn: ({ signal }) => apiRequest(`${base}/members`, { schema: memberListSchema, signal }),
  });
  const invitations = useQuery({
    queryKey: invitationsKey,
    enabled: canManage,
    queryFn: ({ signal }) =>
      apiRequest(`${base}/invitations`, { schema: invitationListSchema, signal }),
  });

  const refreshMembers = () => queryClient.invalidateQueries({ queryKey: membersKey });
  const refreshInvitations = () => queryClient.invalidateQueries({ queryKey: invitationsKey });

  const updateMember = useMutation({
    mutationFn: (input: { id: string; change: { role?: string; status?: string } }) =>
      apiRequest(`${base}/members/${input.id}`, {
        method: 'PATCH',
        body: input.change,
        schema: memberSchema,
      }),
    onSettled: refreshMembers,
  });
  const removeMember = useMutation({
    mutationFn: (id: string) =>
      apiRequest(`${base}/members/${id}`, { method: 'DELETE', schema: okResponseSchema }),
    onSettled: refreshMembers,
  });
  const formRef = useRef<HTMLFormElement>(null);
  const invite = useMutation({
    mutationFn: (body: Record<string, string>) =>
      apiRequest(`${base}/invitations`, { method: 'POST', body, schema: invitationSchema }),
    onSuccess: () => {
      formRef.current?.reset();
      return refreshInvitations();
    },
  });
  const revoke = useMutation({
    mutationFn: (id: string) =>
      apiRequest(`${base}/invitations/${id}`, { method: 'DELETE', schema: okResponseSchema }),
    onSettled: refreshInvitations,
  });

  if (!can(membership, 'members:read')) return <NoAccess />;

  /** Mirrors the server rule: nobody edits themselves, and only owners edit owners. */
  const editable = (member: Member) =>
    canManage && member.userId !== me.user.id && assignable.includes(member.role);

  const submitInvite = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    invite.mutate(formValues(event.currentTarget));
  };
  const actionError = updateMember.error ?? removeMember.error ?? revoke.error;

  return (
    <div className="qr-stack">
      <PageHeader
        title="Team"
        description="Who can use this business account, and what each person can do."
      />
      {actionError ? <Alert tone="danger">{errorMessage(actionError)}</Alert> : null}

      <Card title="Members">
        {members.isPending ? (
          <LoadingState label="Loading team" />
        ) : members.isError ? (
          <ErrorState
            title="The team could not be loaded"
            action={<Button onClick={() => void members.refetch()}>Try again</Button>}
          />
        ) : (
          <Table
            caption="Team members"
            columns={['Name', 'Email', 'Role', 'Status', 'Joined', 'Actions']}
          >
            {members.data.items.map((member) => (
              <tr key={member.id}>
                <td>
                  {member.name}
                  {member.userId === me.user.id ? ' (you)' : ''}
                </td>
                <td>{member.email}</td>
                <td>
                  {editable(member) ? (
                    <SelectField
                      label={`Role for ${member.name}`}
                      hideLabel
                      value={member.role}
                      options={roleOptions(assignable)}
                      onChange={(event) =>
                        updateMember.mutate({ id: member.id, change: { role: event.target.value } })
                      }
                    />
                  ) : (
                    ROLE_LABELS[member.role]
                  )}
                </td>
                <td>
                  {member.status === 'active' ? (
                    <Badge tone="success">Active</Badge>
                  ) : (
                    <Badge tone="warning">Access paused</Badge>
                  )}
                </td>
                <td>{formatDate(member.joinedAt)}</td>
                <td>
                  {editable(member) ? (
                    <span className="qr-row">
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() =>
                          updateMember.mutate({
                            id: member.id,
                            change: { status: member.status === 'active' ? 'disabled' : 'active' },
                          })
                        }

                        aria-label={`${member.status === 'active' ? 'Pause access' : 'Restore access'} for ${member.name}`}
                      >
                        {member.status === 'active' ? 'Pause access' : 'Restore access'}
                      </Button>
                      <ConfirmButton
                        label={`Remove ${member.name}`}
                        question={`Remove ${member.name} from the team?`}
                        confirmLabel="Remove"
                        loading={removeMember.isPending && removeMember.variables === member.id}
                        onConfirm={() => removeMember.mutate(member.id)}
                      >
                        Remove
                      </ConfirmButton>
                    </span>
                  ) : (
                    <span className="qr-muted">None</span>
                  )}
                </td>
              </tr>
            ))}
          </Table>
        )}
      </Card>

      {canManage ? (
        <Card title="Invite someone">
          <div className="qr-stack">
            <form
              ref={formRef}
              className="qr-form qr-form--inline"
              onSubmit={submitInvite}
              noValidate
            >
              <TextField
                label="Email address"
                name="email"
                type="email"
                autoComplete="off"
                required
                error={fieldErrors(invite.error).email}
              />
              <SelectField
                label="Role"
                name="role"
                defaultValue="dispatcher"
                options={roleOptions(assignable)}
              />
              <Button
                type="submit"
                variant="primary"
                loading={invite.isPending}
                disabled={!me.user.emailVerified}
              >
                Send invitation
              </Button>
            </form>
            {!me.user.emailVerified ? (
              <Alert tone="warning" title="Confirm your email address first">
                Invitations can be sent once you open the link we emailed you. The overview page can
                send it again.
              </Alert>
            ) : null}
            {invite.isError ? <Alert tone="danger">{errorMessage(invite.error)}</Alert> : null}
            {invite.isSuccess ? (
              <Alert tone="success">
                The invitation to {invite.data.email} is on its way. It works for 7 days.
              </Alert>
            ) : null}

            {invitations.isPending ? (
              <LoadingState label="Loading invitations" />
            ) : invitations.isError ? (
              <ErrorState title="Invitations could not be loaded" />
            ) : invitations.data.items.length === 0 ? (
              <EmptyState
                title="No pending invitations"
                description="People you invite appear here until they accept."
              />
            ) : (
              <Table
                caption="Pending invitations"
                columns={['Email', 'Role', 'Expires', 'Actions']}
              >
                {invitations.data.items.map((invitation) => (
                  <tr key={invitation.id}>
                    <td>{invitation.email}</td>
                    <td>{ROLE_LABELS[invitation.role]}</td>
                    <td>{formatDate(invitation.expiresAt)}</td>
                    <td>
                      <ConfirmButton
                        label={`Withdraw ${invitation.email}`}
                        question={`Withdraw the invitation for ${invitation.email}?`}
                        confirmLabel="Withdraw"
                        loading={revoke.isPending && revoke.variables === invitation.id}
                        onConfirm={() => revoke.mutate(invitation.id)}
                      >
                        Withdraw
                      </ConfirmButton>
                    </td>
                  </tr>
                ))}
              </Table>
            )}
          </div>
        </Card>
      ) : null}
    </div>
  );
}
