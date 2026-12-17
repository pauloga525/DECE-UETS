import { OutgoingEmail } from '../domain/notification-plan';
import { SessionSnapshot, TutoringEvent } from '../domain/tutoring-event';
import { EmailLogStore, FailedEmailLog } from './ports';
import { ResendFailedEmails } from './resend-failed-emails';

const snapshot: SessionSnapshot = {
  session: {
    id: 's1', status: 'CANCELLED', date: '2026-12-18', startTime: '08:00', endTime: '08:40',
    startsAt: '2026-12-18T13:00:00.000Z', endsAt: '2026-12-18T13:40:00.000Z', location: 'Aula 1',
    subject: 'Matemáticas', level: '9.º EGB', parallel: 'A', autoCompleted: false, startedAt: null, cancelReason: 'Feriado',
  },
  teacher: { id: 't1', name: 'Carlos Andrade', email: 'carlos@uets.edu.ec' },
  students: [
    {
      id: 'a', enrollmentId: 'ea', name: 'Ana Ruiz', enrollmentStatus: 'CANCELLED', attendance: null,
      guardians: [{ name: 'Rosa Ruiz', email: 'rosa@ejemplo.test', relationship: 'Madre' }],
    },
  ],
  report: null,
};
const event: TutoringEvent = { id: 'ev1', type: 'tutoring.cancelled', aggregateId: 's1', occurredAt: '2026-12-17T13:00:00Z', payload: snapshot };

function log(id: string, to: string, audience = 'guardian'): FailedEmailLog {
  return { id, eventId: 'ev1', audience, to, subject: '', status: 'FAILED', attempts: 1 };
}

function setup(failed: FailedEmailLog[], send: (e: OutgoingEmail) => Promise<'SENT'>, found: TutoringEvent | null = event) {
  const rows = new Map(failed.map((f) => [f.id, { ...f }]));
  const logs: EmailLogStore = {
    findById: async (id) => rows.get(id) ?? null,
    findFailed: async (limit, exclude) => [...rows.values()].filter((r) => r.status === 'FAILED' && !exclude.includes(r.id)).slice(0, limit),
    countFailed: async () => [...rows.values()].filter((r) => r.status === 'FAILED').length,
    recordAttempt: async (id, attempts, r) => {
      Object.assign(rows.get(id)!, { status: r.status, attempts });
    },
  };
  const sender = { send: jest.fn(send) };
  const service = new ResendFailedEmails(
    logs,
    { find: async () => found },
    sender,
    { members: async () => [] },
    { portalUrl: 'http://portal', organizerEmail: 'noreply@uets.edu.ec', organizerName: 'DECE' },
  );
  return { service, rows, sender };
}

async function finished(service: ResendFailedEmails) {
  for (let i = 0; i < 100 && service.status().running; i++) await new Promise((r) => setTimeout(r, 5));
  return service.status();
}

describe('ResendFailedEmails', () => {
  it('reenvía solo el correo del destinatario que falló y actualiza la bitácora', async () => {
    const { service, rows, sender } = setup([log('l1', 'ROSA@ejemplo.test')], async () => 'SENT');
    expect(await service.one('l1')).toEqual({ id: 'l1', status: 'SENT' });
    expect(sender.send).toHaveBeenCalledTimes(1);
    expect(sender.send.mock.calls[0][0].to).toBe('rosa@ejemplo.test');
    expect(rows.get('l1')).toMatchObject({ status: 'SENT', attempts: 2 });
  });

  it('si el evento original ya no existe, queda como fallido con el motivo', async () => {
    const { service, sender } = setup([log('l1', 'rosa@ejemplo.test')], async () => 'SENT', null);
    const r = await service.one('l1');
    expect(r?.status).toBe('FAILED');
    expect(r?.error).toMatch(/ya no existe/);
    expect(sender.send).not.toHaveBeenCalled();
  });

  it('lote: respeta el límite del bloque', async () => {
    const { service, sender } = setup(
      [log('l1', 'rosa@ejemplo.test'), log('l2', 'carlos@uets.edu.ec', 'teacher'), log('l3', 'rosa@ejemplo.test')],
      async () => 'SENT',
    );
    await service.startBatch(2);
    const st = await finished(service);
    expect(st).toMatchObject({ total: 2, done: 2, sent: 2, failed: 0, stoppedReason: null });
    expect(sender.send).toHaveBeenCalledTimes(2);
  });

  it('lote: se detiene en cuanto el SMTP rechaza las credenciales', async () => {
    const { service, sender } = setup(
      [log('l1', 'rosa@ejemplo.test'), log('l2', 'carlos@uets.edu.ec', 'teacher')],
      async () => {
        throw Object.assign(new Error('Invalid login: 535-5.7.8 Username and Password not accepted'), { code: 'EAUTH' });
      },
    );
    await service.startBatch(null);
    const st = await finished(service);
    expect(sender.send).toHaveBeenCalledTimes(1);
    expect(st.stoppedReason).toMatch(/SMTP/);
    expect(st).toMatchObject({ total: 2, done: 1, failed: 1, sent: 0 });
  });
});
