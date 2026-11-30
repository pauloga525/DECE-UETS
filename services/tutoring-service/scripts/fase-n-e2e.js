// E2E 2026-11-30: botón "Reenviar correo" de una tutoría programada (docente + representantes).
// Uso (SOLO BD de prueba, con notification-service en MAIL_MODE=log):
//   E2E_DATABASE_URL=postgresql://.../copia?schema=public node scripts/fase-n-e2e.js
const { PrismaClient } = require('@prisma/client');
if (!process.env.E2E_DATABASE_URL) throw new Error('Definí E2E_DATABASE_URL');
if (/tutorias_dev/.test(process.env.E2E_DATABASE_URL)) throw new Error('No uses tutorias_dev: usa una copia');
const db = new PrismaClient({ datasourceUrl: process.env.E2E_DATABASE_URL });
const GW = process.env.GATEWAY ?? 'http://localhost:4000/api';

let fails = 0;
const check = (name, cond, extra = '') => {
  console.log(`${cond ? 'OK  ' : 'FAIL'} ${name}${extra ? ' — ' + extra : ''}`);
  if (!cond) fails++;
};
async function call(tok, method, p, body) {
  const r = await fetch(`${GW}${p}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(tok ? { Authorization: `Bearer ${tok}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, json: await r.json().catch(() => null) };
}
const login = async (email) => (await call(null, 'POST', '/identity/auth/dev-login', { email })).json?.accessToken;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const psych = (await db.$queryRaw`SELECT email FROM identity.users WHERE role::text = 'PSYCHOLOGIST' AND "isActive" LIMIT 1`)[0].email;
  const dece = await login(psych);
  const admin = await login('pauloga@uets.edu.ec');

  // Tutoría programada a futuro con un alumno que tiene representante con correo
  const student = await db.student.findFirstOrThrow({
    where: {
      isActive: true,
      level: { teacherAssignments: { some: { isActive: true } } },
      guardians: { some: { notifications: true, guardian: { email: { not: null } } } },
    },
  });
  const a = await db.teacherAssignment.findFirstOrThrow({ where: { levelId: student.levelId, isActive: true }, include: { teacher: true } });
  const creator = (await db.user.findFirst({ where: { role: 'ADMIN' } })).id;
  const S = await db.tutoringSession.create({
    data: {
      teacherId: a.teacherId, subjectId: a.subjectId, levelId: a.levelId, teacherAssignmentId: a.id, academicPeriodId: a.academicPeriodId,
      date: new Date('2026-12-15'), startTime: '08:00', endTime: '08:40', status: 'SCHEDULED', location: 'Aula E2E', slotKey: 'e2e-n',
      enrollments: { create: { studentId: student.id, reason: 'ACADEMIC_REINFORCEMENT', createdById: creator } },
    },
  });

  let r = await call(dece, 'POST', `/tutorias/tutoring/sessions/${S.id}/resend-notification`);
  check('el DECE reenvía el correo', r.status === 201 && r.json.guardians >= 1, `${r.status} ${JSON.stringify(r.json)}`);
  r = await call(admin, 'POST', `/tutorias/tutoring/sessions/${S.id}/resend-notification`);
  check('un segundo reenvío inmediato: 409 (espera de 5 min)', r.status === 409, `${r.status} ${r.json?.message ?? ''}`);
  const tTok = await login(a.teacher.email);
  r = await call(tTok, 'POST', `/tutorias/tutoring/sessions/${S.id}/resend-notification`);
  check('el docente no reenvía: 403', r.status === 403, `${r.status}`);
  const done = await db.tutoringSession.findFirstOrThrow({ where: { status: 'COMPLETED' } });
  r = await call(dece, 'POST', `/tutorias/tutoring/sessions/${done.id}/resend-notification`);
  check('tutoría ya finalizada: 409', r.status === 409, `${r.status}`);

  const ev = await db.domainEvent.findMany({ where: { aggregateId: S.id, type: 'tutoring.scheduled' } });
  check('se publicó un solo evento de reenvío', ev.length === 1 && ev[0].payload.resent === true);

  // El notification-service (modo log) registra los correos con asunto "Recordatorio"
  let logs = [];
  for (let i = 0; i < 12 && logs.length === 0; i++) {
    await sleep(2500);
    logs = await db.$queryRaw`SELECT audience, "to", subject, status FROM notifications.email_logs WHERE "eventId" = ${ev[0].id}`;
  }
  check('correos al docente y al representante', logs.some((l) => l.audience === 'teacher') && logs.some((l) => l.audience === 'guardian'),
    logs.map((l) => `${l.audience}:${l.status}`).join(', '));
  check('asunto "Recordatorio:" y no se envió de verdad (modo log)', logs.length > 0 && logs.every((l) => l.subject.startsWith('Recordatorio: ') && l.status === 'LOGGED'),
    logs.map((l) => l.subject).join(' | '));

  console.log(fails ? `\n${fails} FALLAS` : '\nTodo OK');
  await db.$disconnect();
  process.exit(fails ? 1 : 0);
})().catch(async (e) => {
  console.error(e);
  await db.$disconnect();
  process.exit(1);
});
