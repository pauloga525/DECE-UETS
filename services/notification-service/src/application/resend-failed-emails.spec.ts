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
    findByEvent: async (eventId, st) => [...rows.values()].filter((r) => st.includes(r.status) && r.eventId === eventId),
    findByStatus: async (st, limit, exclude) =>
      [...rows.values()].filter((r) => st.includes(r.status) && !exclude.includes(r.id)).slice(0, limit),
    countByStatus: async (st) => [...rows.values()].filter((r) => st.includes(r.status)).length,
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
  it('reenvía al docente y a los representantes de la tutoría que fallaron, sin duplicar', async () => {
    const { service, rows, sender } = setup(
      [log('l1', 'ROSA@ejemplo.test'), log('l2', 'carlos@uets.edu.ec', 'teacher'), { ...log('l3', 'x@otro.test'), eventId: 'otro' }],
      async () => 'SENT',
    );
    const r = await service.forEventOf('l1');
    expect(r).toMatchObject({ total: 2, sent: 2, failed: 0, skipped: 0 });
    expect(sender.send.mock.calls.map((c) => c[0].to).sort()).toEqual(['carlos@uets.edu.ec', 'rosa@ejemplo.test']);
    expect(rows.get('l1')).toMatchObject({ status: 'SENT', attempts: 2 });
    expect(rows.get('l2')).toMatchObject({ status: 'SENT', attempts: 2 });
    expect(rows.get('l3')).toMatchObject({ status: 'FAILED', attempts: 1 });
  });

  it('reenvía a la persona real los redirigidos y simulados del aviso, sin tocar los ya enviados', async () => {
    const { service, rows, sender } = setup(
      [
        { ...log('l1', 'rosa@ejemplo.test'), status: 'REDIRECTED' },
        { ...log('l2', 'carlos@uets.edu.ec', 'teacher'), status: 'LOGGED' },
        { ...log('l3', 'carlos@uets.edu.ec', 'teacher'), status: 'SENT' },
      ],
      async () => 'SENT',
    );
    const r = await service.forEventOf('l1');
    expect(r).toMatchObject({ total: 2, sent: 2 });
    expect(rows.get('l3')).toMatchObject({ status: 'SENT', attempts: 1 });
  });

  it('lote "no entregados": incluye redirigidos y simulados', async () => {
    const { service, sender } = setup(
      [{ ...log('l1', 'rosa@ejemplo.test'), status: 'REDIRECTED' }, log('l2', 'carlos@uets.edu.ec', 'teacher'), { ...log('l3', 'carlos@uets.edu.ec', 'teacher'), status: 'SENT' }],
      async () => 'SENT',
    );
    await service.startBatch(null, ['FAILED', 'REDIRECTED', 'LOGGED']);
    expect(await finished(service)).toMatchObject({ total: 2, sent: 2 });
    expect(sender.send).toHaveBeenCalledTimes(2);
  });

  it('lote: al llegar al límite diario de Gmail se detiene y deja el correo como estaba', async () => {
    const { service, rows } = setup(
      [{ ...log('l1', 'rosa@ejemplo.test'), status: 'REDIRECTED' }, log('l2', 'carlos@uets.edu.ec', 'teacher')],
      async () => {
        throw new Error('550 5.4.5 Daily user sending limit exceeded');
      },
    );
    await service.startBatch(null, ['FAILED', 'REDIRECTED']);
    const st = await finished(service);
    expect(st.stoppedReason).toMatch(/límite de envíos/);
    expect(st).toMatchObject({ done: 0, sent: 0 });
    expect(rows.get('l1')).toMatchObject({ status: 'REDIRECTED', attempts: 1 });
  });

  it('desde la fila del docente también cubre a los representantes', async () => {
    const { service, sender } = setup([log('l1', 'rosa@ejemplo.test'), log('l2', 'carlos@uets.edu.ec', 'teacher')], async () => 'SENT');
    await service.forEventOf('l2');
    expect(sender.send).toHaveBeenCalledTimes(2);
  });

  it('si el SMTP rechaza las credenciales, no intenta el resto de la tutoría', async () => {
    const { service, sender } = setup([log('l1', 'rosa@ejemplo.test'), log('l2', 'carlos@uets.edu.ec', 'teacher')], async () => {
      throw Object.assign(new Error('Invalid login: 535-5.7.8'), { code: 'EAUTH' });
    });
    const r = await service.forEventOf('l1');
    expect(sender.send).toHaveBeenCalledTimes(1);
    expect(r).toMatchObject({ total: 2, sent: 0, failed: 1, skipped: 1 });
  });

  it('si el evento original ya no existe, queda como fallido con el motivo', async () => {
    const { service, sender } = setup([log('l1', 'rosa@ejemplo.test')], async () => 'SENT', null);
    const r = await service.forEventOf('l1');
    expect(r?.failed).toBe(1);
    expect(r?.results[0].error).toMatch(/ya no existe/);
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
