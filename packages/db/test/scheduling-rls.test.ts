import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDatabase,
  createPool,
  eq,
  newId,
  schema,
  withTenant,
  type Database,
} from '../src/index';
import { testUrls, withAdmin } from '../src/testing';

const { appointments, calendarConnections } = schema;

const side = () => ({
  tenant: newId(),
  contact: newId(),
  user: newId(),
  membership: newId(),
  appointment: newId(),
});
const a = side();
const b = side();

let pool: pg.Pool;
let db: Database;

const insertAppointment = (
  admin: { query: (sql: string, values: unknown[]) => Promise<unknown> },
  s: ReturnType<typeof side>,
  id: string,
  starts: string,
  ends: string,
  status = 'scheduled',
) =>
  admin.query(
    `insert into appointments (id, tenant_id, contact_id, technician_membership_id, status,
       starts_at, ends_at, time_zone, cancel_reason)
     values ($1, $2, $3, $4, $5, $6, $7, 'UTC', $8)`,
    [
      id,
      s.tenant,
      s.contact,
      s.membership,
      status,
      starts,
      ends,
      status === 'cancelled' ? 'x' : null,
    ],
  );

beforeAll(async () => {
  pool = createPool(testUrls().appUrl, { max: 3 });
  db = createDatabase(pool);
  await withAdmin(async (admin) => {
    for (const s of [a, b]) {
      await admin.query('insert into tenants (id, name, slug) values ($1, $2, $3)', [
        s.tenant,
        'Visits',
        `sch-${s.tenant.slice(-12)}`,
      ]);
      await admin.query(
        "insert into contacts (id, tenant_id, name, name_key) values ($1, $2, 'Visitor', 'visitor')",
        [s.contact, s.tenant],
      );
      await admin.query(
        "insert into users (id, email, name, password_hash) values ($1, $2, 'Tech', 'x')",
        [s.user, `tech-${s.user}@example.test`],
      );
      await admin.query(
        "insert into memberships (id, tenant_id, user_id, role) values ($1, $2, $3, 'technician')",
        [s.membership, s.tenant, s.user],
      );
      await insertAppointment(
        admin,
        s,
        s.appointment,
        '2027-03-15T13:00:00Z',
        '2027-03-15T14:00:00Z',
      );
      await admin.query(
        "insert into calendar_connections (tenant_id, provider, status, encrypted_refresh_token) values ($1, 'google', 'connected', 'v1:x:y:z')",
        [s.tenant],
      );
    }
  });
});

afterAll(async () => {
  await withAdmin(async (admin) => {
    await admin.query('delete from tenants where id = any($1::uuid[])', [[a.tenant, b.tenant]]);
    await admin.query('delete from users where id = any($1::uuid[])', [[a.user, b.user]]);
  });
  await pool.end();
});

describe('appointments and calendar connections', () => {
  it('are visible only inside their own business', async () => {
    const seen = await withTenant(db, a.tenant, async (tx) => ({
      appointments: await tx.select({ id: appointments.id }).from(appointments),
      connections: await tx.select({ id: calendarConnections.tenantId }).from(calendarConnections),
    }));
    expect(seen.appointments).toEqual([{ id: a.appointment }]);
    expect(seen.connections).toEqual([{ id: a.tenant }]);
  });

  it('cannot be read, changed, removed or planted from another business', async () => {
    const result = await withTenant(db, a.tenant, async (tx) => ({
      read: await tx.select().from(appointments).where(eq(appointments.id, b.appointment)),
      updated: await tx
        .update(appointments)
        .set({ notes: 'tampered' })
        .where(eq(appointments.id, b.appointment))
        .returning({ id: appointments.id }),
      deleted: await tx
        .delete(calendarConnections)
        .where(eq(calendarConnections.tenantId, b.tenant))
        .returning({ id: calendarConnections.tenantId }),
      token: await tx
        .select({ token: calendarConnections.encryptedRefreshToken })
        .from(calendarConnections)
        .where(eq(calendarConnections.tenantId, b.tenant)),
    }));
    expect(result).toEqual({ read: [], updated: [], deleted: [], token: [] });
    await expect(
      withTenant(db, a.tenant, (tx) =>
        tx.insert(appointments).values({
          id: newId(),
          tenantId: b.tenant,
          contactId: b.contact,
          status: 'pending_approval',
          startsAt: new Date('2027-03-15T13:00:00Z'),
          endsAt: new Date('2027-03-15T14:00:00Z'),
          timeZone: 'UTC',
        }),
      ),
    ).rejects.toThrow();
  });

  it('are refused by the database when one technician would be in two places', async () => {
    const attempt = (starts: string, ends: string, status = 'scheduled') =>
      withAdmin((admin) => insertAppointment(admin, a, newId(), starts, ends, status));
    await expect(attempt('2027-03-15T13:30:00Z', '2027-03-15T14:30:00Z')).rejects.toThrow(
      /appointments_no_double_booking/,
    );
    await expect(attempt('2027-03-15T12:59:00Z', '2027-03-15T13:01:00Z')).rejects.toThrow(
      /appointments_no_double_booking/,
    );
    // Back to back, and anything that holds no time, is allowed.
    await expect(attempt('2027-03-15T14:00:00Z', '2027-03-15T15:00:00Z')).resolves.toBeDefined();
    await expect(
      attempt('2027-03-15T13:00:00Z', '2027-03-15T14:00:00Z', 'cancelled'),
    ).resolves.toBeDefined();
    await expect(
      attempt('2027-03-15T13:00:00Z', '2027-03-15T14:00:00Z', 'pending_approval'),
    ).resolves.toBeDefined();
    // The other business's technician is free at the same time.
    await expect(
      withAdmin((admin) =>
        insertAppointment(admin, b, newId(), '2027-03-15T14:00:00Z', '2027-03-15T15:00:00Z'),
      ),
    ).resolves.toBeDefined();
  });

  it('must end after they start', async () => {
    await expect(
      withAdmin((admin) =>
        insertAppointment(admin, a, newId(), '2027-03-16T14:00:00Z', '2027-03-16T14:00:00Z'),
      ),
    ).rejects.toThrow();
  });
});
