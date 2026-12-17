'use client';

import { useEffect, useRef, useState } from 'react';
import { api, ApiError, notificationsApi } from '@/lib/api';
import { useRequireAuth } from '@/lib/auth';
import type { EmailLogEntry, EmailLogStatus, EmailResendJob, PendingDomainEvent } from '@/lib/types';
import { Card } from '@/components/ui/Card';
import { Input } from '@/components/ui/Input';
import { Select } from '@/components/ui/Select';
import { Badge } from '@/components/ui/Badge';
import { EmptyState, ErrorState, Spinner } from '@/components/ui/EmptyState';
import { Button } from '@/components/ui/Button';

const PAGE_SIZE = 20;
const BLOCK_SIZE = 200;

const STATUS_LABEL: Record<EmailLogStatus, string> = {
  FAILED: 'Falló',
  SENT: 'Enviado',
  REDIRECTED: 'Redirigido (prueba)',
  LOGGED: 'Simulado (no salió)',
};
const STATUS_TONE: Record<EmailLogStatus, 'danger' | 'accent' | 'waitlist' | 'neutral'> = {
  FAILED: 'danger',
  SENT: 'accent',
  REDIRECTED: 'waitlist',
  LOGGED: 'neutral',
};
const AUDIENCE_LABEL: Record<string, string> = { teacher: 'Docente', guardian: 'Representante', dece: 'DECE' };
const EVENT_LABEL: Record<string, string> = {
  'tutoring.scheduled': 'Tutoría agendada',
  'tutoring.enrollments_added': 'Alumnos agregados',
  'tutoring.started': 'Tutoría iniciada',
  'tutoring.completed': 'Tutoría realizada',
  'tutoring.auto_closed': 'Cierre automático',
  'tutoring.report_submitted': 'Informe enviado',
  'tutoring.cancelled': 'Tutoría cancelada',
  'tutoring.rescheduled': 'Tutoría reprogramada',
};

const fmt = (iso: string) => new Date(iso).toLocaleString('es-EC');

export default function EmailLogsPage() {
  useRequireAuth(['ADMIN']);
  const [entries, setEntries] = useState<EmailLogEntry[] | null>(null);
  const [total, setTotal] = useState(0);
  const [counts, setCounts] = useState<Partial<Record<EmailLogStatus, number>>>({});
  const [skip, setSkip] = useState(0);
  const [status, setStatus] = useState<EmailLogStatus | ''>('FAILED');
  const [q, setQ] = useState('');
  const [error, setError] = useState(false);
  const [pending, setPending] = useState<PendingDomainEvent[] | null>(null);
  const [pendingError, setPendingError] = useState(false);
  const [job, setJob] = useState<EmailResendJob | null>(null);
  const [resending, setResending] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const wasRunning = useRef(false);

  function load() {
    setError(false);
    const params = new URLSearchParams({ skip: String(skip), take: String(PAGE_SIZE) });
    if (status) params.set('status', status);
    if (q.trim()) params.set('q', q.trim());
    notificationsApi
      .get<{ items: EmailLogEntry[]; total: number; counts: Partial<Record<EmailLogStatus, number>> }>(
        `/email-logs?${params.toString()}`,
      )
      .then((res) => {
        setEntries(res.items);
        setTotal(res.total);
        setCounts(res.counts);
      })
      .catch(() => setError(true));
  }

  function loadPending() {
    setPendingError(false);
    api
      .get<PendingDomainEvent[]>('/events/pending')
      .then(setPending)
      .catch(() => setPendingError(true));
  }

  useEffect(load, [skip, status, q]);
  useEffect(loadPending, []);

  // Avance del reenvío masivo: se consulta cada 2 s mientras corre; al terminar se recarga la lista.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    let alive = true;
    const poll = () =>
      notificationsApi
        .get<EmailResendJob>('/email-logs/resend-status')
        .then((st) => {
          if (!alive) return;
          setJob(st);
          if (wasRunning.current && !st.running) load();
          wasRunning.current = st.running;
          if (st.running) timer = setTimeout(poll, 2000);
        })
        .catch(() => undefined);
    if (job === null || job.running) poll();
    return () => {
      alive = false;
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [job?.running, job?.startedAt]);

  // Reenvía todos los correos fallidos de esa tutoría: docente y representantes (pedido 2026-12-17).
  async function resendOne(e: EmailLogEntry) {
    setNotice(null);
    setResending(e.id);
    try {
      const r = await notificationsApi.post<{
        total: number;
        sent: number;
        failed: number;
        skipped: number;
        results: { status: EmailLogStatus; error?: string; to?: string; audience?: string }[];
      }>(`/email-logs/${e.id}/resend`);
      const who = (x: { to?: string; audience?: string }) => `${x.to} (${AUDIENCE_LABEL[x.audience ?? ''] ?? x.audience})`;
      const ok = r.results.filter((x) => x.status !== 'FAILED');
      const bad = r.results.filter((x) => x.status === 'FAILED');
      const parts = [
        ok.length ? `Reenviado a ${ok.map(who).join(', ')}.` : '',
        bad.length ? `No se pudo reenviar a ${bad.map(who).join(', ')}: ${bad[0].error ?? 'error desconocido'}` : '',
        r.skipped ? `${r.skipped} correo(s) de esta tutoría no se intentaron.` : '',
      ].filter(Boolean);
      setNotice({
        tone: bad.length || r.skipped ? 'error' : 'ok',
        text: r.total === 0 ? 'Este aviso ya no tiene correos por reenviar.' : parts.join(' '),
      });
      load();
    } catch (err) {
      setNotice({ tone: 'error', text: err instanceof ApiError ? err.message : 'No se pudo reenviar el correo' });
    } finally {
      setResending(null);
    }
  }

  // Reenvía a las personas reales todo lo que no les llegó: fallidos, redirigidos a la casilla
  // de prueba y simulados (pedido 2026-12-17).
  async function resendBatch(limit: number | null) {
    const n = limit === null ? undeliveredCount : Math.min(limit, undeliveredCount);
    if (
      !window.confirm(
        `¿Reenviar ${n} correo(s) no entregado(s) a sus destinatarios reales (docentes, representantes y DECE)?\n\n` +
          'Se envían de los más antiguos a los más nuevos. Incluye avisos de tutorías ya pasadas o canceladas. ' +
          'Gmail permite unos 2.000 correos por día: si se llega al límite, el reenvío se detiene y se continúa mañana.',
      )
    )
      return;
    setNotice(null);
    try {
      const st = await notificationsApi.post<EmailResendJob>('/email-logs/resend-failed', { limit, scope: 'undelivered' });
      wasRunning.current = true;
      setJob(st);
    } catch (err) {
      setNotice({ tone: 'error', text: err instanceof ApiError ? err.message : 'No se pudo iniciar el reenvío' });
    }
  }

  const undeliveredCount = (counts.FAILED ?? 0) + (counts.REDIRECTED ?? 0) + (counts.LOGGED ?? 0);
  const running = !!job?.running;
  const notRealMode = !!job?.mailMode && job.mailMode !== 'send';

  return (
    <div>
      <h1 className="mb-1 text-2xl">Correos enviados</h1>
      <p className="mb-6 text-sm text-ink-soft">
        Cada correo que el sistema intentó mandar: a quién, de qué tutoría y si salió o falló (con el motivo).
      </p>

      <div className="mb-6 flex flex-wrap gap-3">
        {(['FAILED', 'SENT', 'REDIRECTED', 'LOGGED'] as EmailLogStatus[]).map((s) => (
          <button
            key={s}
            type="button"
            onClick={() => {
              setSkip(0);
              setStatus(s);
            }}
            className={`rounded-md border px-4 py-2 text-left text-sm transition-colors ${
              status === s ? 'border-accent bg-accent-tint' : 'border-line bg-white hover:border-accent'
            }`}
          >
            <div className="font-mono text-[11px] uppercase tracking-wide text-ink-soft">{STATUS_LABEL[s]}</div>
            <div className={`text-xl font-semibold ${s === 'FAILED' && counts[s] ? 'text-status-danger' : ''}`}>
              {counts[s] ?? 0}
            </div>
          </button>
        ))}
      </div>

      <h2 className="mb-2 text-lg">Avisos que todavía no se procesan</h2>
      <p className="mb-3 text-sm text-ink-soft">
        Tutorías cuyo aviso no llegó al servicio de correos (por ejemplo, porque estaba caído). El sistema los
        reintenta solo; mientras sigan aquí, no se mandó ningún correo de ellos.
      </p>
      <div className="mb-8">
        {pendingError && <ErrorState title="No se pudieron cargar los avisos pendientes" onRetry={loadPending} />}
        {!pendingError && !pending && <Spinner />}
        {!pendingError && pending && pending.length === 0 && (
          <EmptyState title="No hay avisos pendientes: todo se entregó al servicio de correos." />
        )}
        {!pendingError && pending && pending.length > 0 && (
          <Card>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="bg-white font-mono text-[11px] uppercase tracking-wide text-ink-soft">
                  <tr className="border-b border-line">
                    <th className="px-4 py-2 text-left">Creado</th>
                    <th className="px-4 py-2 text-left">Aviso</th>
                    <th className="px-4 py-2 text-left">Tutoría</th>
                    <th className="px-4 py-2 text-left">Intentos</th>
                    <th className="px-4 py-2 text-left">Último error</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {pending.map((e) => (
                    <tr key={e.id}>
                      <td className="px-4 py-2 font-mono text-xs text-ink-soft">{fmt(e.createdAt)}</td>
                      <td className="px-4 py-2">{EVENT_LABEL[e.type] ?? e.type}</td>
                      <td className="px-4 py-2">
                        {e.subject ?? '—'}
                        <div className="text-xs text-ink-soft">
                          {[e.date, e.teacher].filter(Boolean).join(' · ')}
                        </div>
                      </td>
                      <td className="px-4 py-2">
                        {e.attempts}
                        <div className="text-xs text-ink-soft">próximo: {fmt(e.nextAttemptAt)}</div>
                      </td>
                      <td className="max-w-xs px-4 py-2 text-xs text-status-danger">{e.lastError ?? '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>
        )}
      </div>

      <h2 className="mb-3 text-lg">Bitácora de correos</h2>

      {notRealMode && (
        <div className="mb-4 rounded-md bg-red-50 px-3 py-2 text-sm text-status-danger">
          El servicio de correo está en modo <strong>{job?.mailMode}</strong>: los correos no llegan a las personas reales
          ({job?.mailMode === 'redirect' ? 'van a la casilla de prueba' : 'solo se guardan como archivo'}). Pon{' '}
          <code>MAIL_MODE=send</code> en el .env del servidor y reinicia notification-service.
        </div>
      )}

      {(undeliveredCount > 0 || running || job?.finishedAt) && (
        <Card className="mb-4 p-4">
          <div className="flex flex-wrap items-center gap-3">
            <span className="text-sm">
              {running
                ? 'Reenviando a los destinatarios reales…'
                : `${undeliveredCount} correo(s) no entregado(s) (fallidos, redirigidos o simulados).`}
            </span>
            {!running && undeliveredCount > 0 && (
              <>
                {undeliveredCount > BLOCK_SIZE && (
                  <Button variant="secondary" disabled={notRealMode} onClick={() => resendBatch(BLOCK_SIZE)}>
                    Reenviar {BLOCK_SIZE}
                  </Button>
                )}
                <Button disabled={notRealMode} onClick={() => resendBatch(null)}>
                  Reenviar todos los no entregados ({undeliveredCount})
                </Button>
              </>
            )}
          </div>
          {job && (job.running || job.finishedAt) && job.total > 0 && (
            <div className="mt-3">
              <div className="h-2 w-full overflow-hidden rounded-full bg-line">
                <div className="h-full bg-accent transition-all" style={{ width: `${Math.round((job.done / job.total) * 100)}%` }} />
              </div>
              <p className="mt-1 text-xs text-ink-soft">
                {job.done} de {job.total} · enviados {job.sent} · fallidos {job.failed}
                {!job.running && job.finishedAt && ` · terminó ${fmt(job.finishedAt)}`}
              </p>
            </div>
          )}
          {job?.stoppedReason && <p className="mt-2 text-sm text-status-danger">{job.stoppedReason}</p>}
        </Card>
      )}

      {notice && (
        <div
          className={`mb-4 rounded-md px-3 py-2 text-sm ${
            notice.tone === 'ok' ? 'bg-accent-tint text-accent-ink' : 'bg-red-50 text-status-danger'
          }`}
        >
          {notice.text}
        </div>
      )}
      <div className="mb-4 flex flex-wrap items-end gap-3">
        <Select
          label="Estado"
          value={status}
          onChange={(e) => {
            setSkip(0);
            setStatus(e.target.value as EmailLogStatus | '');
          }}
        >
          <option value="">Todos</option>
          {(Object.keys(STATUS_LABEL) as EmailLogStatus[]).map((s) => (
            <option key={s} value={s}>
              {STATUS_LABEL[s]}
            </option>
          ))}
        </Select>
        <Input
          label="Buscar"
          placeholder="Correo o asunto"
          value={q}
          onChange={(e) => {
            setSkip(0);
            setQ(e.target.value);
          }}
        />
      </div>

      {error && <ErrorState title="No se pudo cargar la bitácora de correos" onRetry={load} />}
      {!error && !entries && <Spinner />}
      {!error && entries && entries.length === 0 && <EmptyState title="No hay correos para los filtros seleccionados." />}
      {!error && entries && entries.length > 0 && (
        <>
          <Card>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="bg-white font-mono text-[11px] uppercase tracking-wide text-ink-soft">
                  <tr className="border-b border-line">
                    <th className="px-4 py-2 text-left">Fecha</th>
                    <th className="px-4 py-2 text-left">Estado</th>
                    <th className="px-4 py-2 text-left">Para</th>
                    <th className="px-4 py-2 text-left">Asunto</th>
                    <th className="px-4 py-2 text-left">Motivo del fallo</th>
                    <th className="px-4 py-2" />
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {entries.map((e) => (
                    <tr key={e.id}>
                      <td className="px-4 py-2 font-mono text-xs text-ink-soft">{fmt(e.createdAt)}</td>
                      <td className="px-4 py-2">
                        <Badge tone={STATUS_TONE[e.status] ?? 'neutral'}>{STATUS_LABEL[e.status] ?? e.status}</Badge>
                      </td>
                      <td className="px-4 py-2">
                        {e.to}
                        <div className="text-xs text-ink-soft">{AUDIENCE_LABEL[e.audience] ?? e.audience}</div>
                      </td>
                      <td className="px-4 py-2">
                        {e.subject}
                        <div className="text-xs text-ink-soft">{EVENT_LABEL[e.eventType] ?? e.eventType}</div>
                      </td>
                      <td className="max-w-xs px-4 py-2 text-xs text-status-danger">
                        {e.error ?? '—'}
                        {e.attempts > 1 && (
                          <div className="mt-1 text-ink-soft">
                            {e.attempts} intentos{e.lastAttemptAt ? ` · último ${fmt(e.lastAttemptAt)}` : ''}
                          </div>
                        )}
                      </td>
                      <td className="px-4 py-2 text-right">
                        {e.status !== 'SENT' && (
                          <Button
                            variant="secondary"
                            className="px-3 py-1 text-xs"
                            disabled={running || notRealMode || resending !== null}
                            onClick={() => resendOne(e)}
                            title="Reenvía a las personas reales los correos no entregados de este aviso: docente, representantes y DECE"
                          >
                            {resending === e.id ? 'Reenviando…' : 'Reenviar'}
                          </Button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>
          <div className="mt-3 flex items-center justify-between text-sm text-ink-soft">
            <span>
              {skip + 1}–{Math.min(skip + PAGE_SIZE, total)} de {total}
            </span>
            <div className="flex gap-2">
              <Button variant="secondary" disabled={skip === 0} onClick={() => setSkip(Math.max(0, skip - PAGE_SIZE))}>
                Anterior
              </Button>
              <Button variant="secondary" disabled={skip + PAGE_SIZE >= total} onClick={() => setSkip(skip + PAGE_SIZE)}>
                Siguiente
              </Button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
