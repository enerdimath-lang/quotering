import {
  ANSWER_TYPE_LABELS,
  ANSWER_TYPES,
  applyTemplateResponseSchema,
  MAX_QUESTIONS_PER_SERVICE,
  serviceListSchema,
  serviceSchema,
  templateListSchema,
  type AnswerType,
  type Service,
} from '@quotering/shared';
import {
  Alert,
  Badge,
  Button,
  Card,
  CheckboxField,
  EmptyState,
  ErrorState,
  LoadingState,
  PageHeader,
  SelectField,
  Table,
  TextField,
} from '@quotering/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState, type FormEvent } from 'react';
import { apiRequest } from '../../lib/api';
import { errorMessage, fieldErrors, formValues } from '../../lib/forms';
import { can, NoAccess } from '../../lib/session';
import { splitList, useTenantApi } from '../../lib/tenantApi';

interface DraftQuestion {
  /** Set for a question that already exists. */
  id?: string;
  /** Stable while editing, so inputs keep their focus when rows are added or removed. */
  rowId: string;
  prompt: string;
  answerType: AnswerType;
  options: string;
  required: boolean;
}

const isChoice = (type: AnswerType) => type === 'single_choice' || type === 'multi_choice';
let rowCounter = 0;
const newRowId = () => `row-${(rowCounter += 1)}`;

function QuestionEditor({
  service,
  base,
  onSaved,
  onClose,
}: {
  service: Service;
  base: string;
  onSaved: (service: Service) => void;
  onClose: () => void;
}) {
  const [rows, setRows] = useState<DraftQuestion[]>(() =>
    service.questions.map((question) => ({
      id: question.id,
      rowId: question.id,
      prompt: question.prompt,
      answerType: question.answerType,
      options: question.options.join(', '),
      required: question.required,
    })),
  );
  const save = useMutation({
    mutationFn: () =>
      apiRequest(`${base}/services/${service.id}/questions`, {
        method: 'PUT',
        body: {
          questions: rows.map((row) => ({
            ...(row.id ? { id: row.id } : {}),
            prompt: row.prompt,
            answerType: row.answerType,
            options: isChoice(row.answerType) ? splitList(row.options) : [],
            required: row.required,
          })),
        },
        schema: serviceSchema,
      }),
    onSuccess: onSaved,
  });
  const change = (rowId: string, patch: Partial<DraftQuestion>) =>
    setRows((current) => current.map((row) => (row.rowId === rowId ? { ...row, ...patch } : row)));
  const errors = fieldErrors(save.error);

  return (
    <Card title={`Questions for ${service.name}`} headingLevel={3}>
      <form
        className="qr-stack"
        onSubmit={(event) => {
          event.preventDefault();
          save.mutate();
        }}
        noValidate
      >
        <p className="qr-muted">
          Customers are asked these when they request this service. Ask only what you need to quote
          or schedule the job.
        </p>
        {save.isError ? <Alert tone="danger">{errorMessage(save.error)}</Alert> : null}
        {rows.length === 0 ? <p>No questions yet.</p> : null}
        {rows.map((row, index) => (
          <fieldset key={row.rowId} className="qr-fieldset">
            <legend>Question {index + 1}</legend>
            <div className="qr-grid-2">
              <TextField
                label="Question"
                value={row.prompt}
                onChange={(event) => change(row.rowId, { prompt: event.target.value })}
                error={errors[`questions/${index}/prompt`]}
              />
              <SelectField
                label="Answer"
                value={row.answerType}
                options={ANSWER_TYPES.map((value) => ({ value, label: ANSWER_TYPE_LABELS[value] }))}
                onChange={(event) =>
                  change(row.rowId, { answerType: event.target.value as AnswerType })
                }
              />
              {isChoice(row.answerType) ? (
                <TextField
                  label="Choices"
                  value={row.options}
                  hint="Separate choices with commas."
                  onChange={(event) => change(row.rowId, { options: event.target.value })}
                  error={errors[`questions/${index}/options`]}
                />
              ) : null}
            </div>
            <div className="qr-row">
              <CheckboxField
                label="An answer is required"
                checked={row.required}
                onChange={(event) => change(row.rowId, { required: event.target.checked })}
              />
              <Button
                size="sm"
                variant="ghost"
                aria-label={`Remove question ${index + 1}`}
                onClick={() =>
                  setRows((current) => current.filter((other) => other.rowId !== row.rowId))
                }
              >
                Remove
              </Button>
            </div>
          </fieldset>
        ))}
        <div className="qr-row">
          <Button
            disabled={rows.length >= MAX_QUESTIONS_PER_SERVICE}
            onClick={() =>
              setRows((current) => [
                ...current,
                { rowId: newRowId(), prompt: '', answerType: 'text', options: '', required: false },
              ])
            }
          >
            Add a question
          </Button>
          <Button type="submit" variant="primary" loading={save.isPending}>
            Save questions
          </Button>
          <Button variant="ghost" onClick={onClose}>
            Close
          </Button>
        </div>
      </form>
    </Card>
  );
}

/** Changes a service's name, usual length and whether it can be an emergency. */
function ServiceEditor({
  service,
  base,
  onSaved,
  onClose,
}: {
  service: Service;
  base: string;
  onSaved: () => void;
  onClose: () => void;
}) {
  const save = useMutation({
    mutationFn: (values: Record<string, string>) =>
      apiRequest(`${base}/services/${service.id}`, {
        method: 'PATCH',
        body: {
          name: values.name,
          durationMinutes: values.durationMinutes ? Number(values.durationMinutes) : null,
          emergencyEligible: values.emergencyEligible === 'on',
        },
        schema: serviceSchema,
      }),
    onSuccess: onSaved,
  });
  const errors = fieldErrors(save.error);
  return (
    <Card title={`Change ${service.name}`} headingLevel={3}>
      <form
        className="qr-form"
        onSubmit={(event) => {
          event.preventDefault();
          save.mutate(formValues(event.currentTarget));
        }}
        noValidate
      >
        {save.isError ? <Alert tone="danger">{errorMessage(save.error)}</Alert> : null}
        <div className="qr-grid-2">
          <TextField
            label="Name of the service"
            name="name"
            defaultValue={service.name}
            autoFocus
            required
            error={errors.name}
          />
          <TextField
            label="Usual length (minutes)"
            name="durationMinutes"
            type="number"
            min={15}
            max={1440}
            step={15}
            defaultValue={service.durationMinutes === null ? '' : String(service.durationMinutes)}
            hint="Used for new bookings. Visits already booked keep their length."
            error={errors.durationMinutes}
          />
        </div>
        <CheckboxField
          label="Can be booked as an emergency"
          name="emergencyEligible"
          defaultChecked={service.emergencyEligible}
        />
        <div className="qr-row">
          <Button type="submit" variant="primary" loading={save.isPending}>
            Save service
          </Button>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
        </div>
      </form>
    </Card>
  );
}

export function ServicesPage() {
  const { membership, base, key } = useTenantApi();
  const queryClient = useQueryClient();
  const allowed = can(membership, 'settings:read');
  const canEdit = can(membership, 'settings:write');
  const [editing, setEditing] = useState<string | null>(null);
  const [changing, setChanging] = useState<string | null>(null);
  const addForm = useRef<HTMLFormElement>(null);

  const services = useQuery({
    queryKey: key('services'),
    enabled: allowed,
    queryFn: ({ signal }) => apiRequest(`${base}/services`, { schema: serviceListSchema, signal }),
  });
  const templates = useQuery({
    queryKey: key('templates'),
    enabled: allowed,
    queryFn: ({ signal }) =>
      apiRequest(`${base}/templates`, { schema: templateListSchema, signal }),
  });

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: key('onboarding') });
    void queryClient.invalidateQueries({ queryKey: key('templates') });
    return queryClient.invalidateQueries({ queryKey: key('services') });
  };
  const applyTemplate = useMutation({
    mutationFn: (templateKey: string) =>
      apiRequest(`${base}/templates/apply`, {
        method: 'POST',
        body: { key: templateKey },
        schema: applyTemplateResponseSchema,
      }),
    onSuccess: refresh,
  });
  const addService = useMutation({
    mutationFn: (values: Record<string, string>) =>
      apiRequest(`${base}/services`, {
        method: 'POST',
        body: {
          name: values.name,
          durationMinutes: values.durationMinutes ? Number(values.durationMinutes) : null,
          emergencyEligible: values.emergencyEligible === 'on',
        },
        schema: serviceSchema,
      }),
    onSuccess: () => {
      addForm.current?.reset();
      return refresh();
    },
  });
  const setActive = useMutation({
    mutationFn: (input: { id: string; active: boolean }) =>
      apiRequest(`${base}/services/${input.id}`, {
        method: 'PATCH',
        body: { active: input.active },
        schema: serviceSchema,
      }),
    onSettled: refresh,
  });

  if (!allowed) return <NoAccess />;
  const submitService = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    addService.mutate(formValues(event.currentTarget));
  };
  const editingService = services.data?.items.find((service) => service.id === editing);
  const changingService = services.data?.items.find((service) => service.id === changing);
  const addErrors = fieldErrors(addService.error);

  return (
    <div className="qr-stack">
      <PageHeader
        title="Services"
        description="What the business offers, and what to ask a customer who requests it."
      />

      {canEdit ? (
        <Card title="Start from a template">
          <div className="qr-stack">
            <p className="qr-muted">
              A template adds a starting list of services and questions for a trade. It never
              changes or removes what you already have, so it is safe to apply more than once.
            </p>
            {applyTemplate.isError ? (
              <Alert tone="danger">{errorMessage(applyTemplate.error)}</Alert>
            ) : null}
            {applyTemplate.isSuccess ? (
              <Alert tone="success">
                Added {applyTemplate.data.servicesAdded} services and{' '}
                {applyTemplate.data.questionsAdded} questions.
              </Alert>
            ) : null}
            {templates.isPending ? (
              <LoadingState label="Loading templates" />
            ) : templates.isError ? (
              <ErrorState title="Templates could not be loaded" />
            ) : (
              <ul className="qr-checklist">
                {templates.data.items.map((template) => (
                  <li key={template.key}>
                    <div>
                      <strong>{template.name}</strong>{' '}
                      {template.appliedVersion !== null ? (
                        <Badge tone="success">Applied</Badge>
                      ) : null}
                      <div className="qr-muted">
                        {template.description} {template.serviceCount} services.
                      </div>
                    </div>
                    <Button
                      size="sm"
                      aria-label={`Apply the ${template.name} template`}
                      loading={applyTemplate.isPending && applyTemplate.variables === template.key}
                      onClick={() => applyTemplate.mutate(template.key)}
                    >
                      {template.appliedVersion !== null &&
                      template.appliedVersion < template.version
                        ? 'Update'
                        : 'Apply'}
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </Card>
      ) : null}

      <Card title="Your services">
        {setActive.isError ? <Alert tone="danger">{errorMessage(setActive.error)}</Alert> : null}
        {services.isPending ? (
          <LoadingState label="Loading services" />
        ) : services.isError ? (
          <ErrorState
            title="Services could not be loaded"
            action={<Button onClick={() => void services.refetch()}>Try again</Button>}
          />
        ) : services.data.items.length === 0 ? (
          <EmptyState
            title="No services yet"
            description="Apply a template above or add your first service below."
          />
        ) : (
          <Table
            caption="Services"
            columns={['Service', 'Category', 'Length', 'Questions', 'Status', 'Actions']}
          >
            {services.data.items.map((service) => (
              <tr key={service.id}>
                <td>
                  {service.name}{' '}
                  {service.emergencyEligible ? <Badge tone="warning">Emergency</Badge> : null}
                </td>
                <td>{service.category ?? ''}</td>
                <td>{service.durationMinutes ? `${service.durationMinutes} min` : ''}</td>
                <td>{service.questions.length}</td>
                <td>
                  {service.active ? (
                    <Badge tone="success">Offered</Badge>
                  ) : (
                    <Badge>Not offered</Badge>
                  )}
                </td>
                <td>
                  {canEdit ? (
                    <span className="qr-row">
                      <Button
                        size="sm"
                        variant="ghost"
                        aria-label={`Change ${service.name}`}
                        onClick={() => {
                          setEditing(null);
                          setChanging(service.id);
                        }}
                      >
                        Change
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        aria-label={`Edit questions for ${service.name}`}
                        onClick={() => {
                          setChanging(null);
                          setEditing(service.id);
                        }}
                      >
                        Questions
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        aria-label={`${service.active ? 'Stop offering' : 'Offer'} ${service.name}`}
                        onClick={() =>
                          setActive.mutate({ id: service.id, active: !service.active })
                        }
                      >
                        {service.active ? 'Stop offering' : 'Offer'}
                      </Button>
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

      {canEdit && changingService ? (
        <ServiceEditor
          key={changingService.id}
          service={changingService}
          base={base}
          onClose={() => setChanging(null)}
          onSaved={() => {
            setChanging(null);
            void refresh();
          }}
        />
      ) : null}

      {canEdit && editingService ? (
        <QuestionEditor
          key={editingService.id}
          service={editingService}
          base={base}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            void refresh();
          }}
        />
      ) : null}

      {canEdit ? (
        <Card title="Add a service">
          <form ref={addForm} className="qr-form" onSubmit={submitService} noValidate>
            {addService.isError ? (
              <Alert tone="danger">{errorMessage(addService.error)}</Alert>
            ) : null}
            <div className="qr-grid-2">
              <TextField label="Service name" name="name" required error={addErrors.name} />
              <TextField
                label="Usual length in minutes"
                name="durationMinutes"
                type="number"
                min={15}
                max={1440}
                step={15}
                hint="Optional. Used when booking appointments."
                error={addErrors.durationMinutes}
              />
            </div>
            <CheckboxField
              label="Can be an emergency"
              name="emergencyEligible"
              hint="Requests for this service can be escalated to your emergency contacts."
            />
            <div>
              <Button type="submit" variant="primary" loading={addService.isPending}>
                Add service
              </Button>
            </div>
          </form>
        </Card>
      ) : null}
    </div>
  );
}
