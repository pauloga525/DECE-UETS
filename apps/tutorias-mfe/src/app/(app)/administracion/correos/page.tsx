'use client';

import { useEffect, useState } from 'react';
import { api, notificationsApi } from '@/lib/api';
import { useRequireAuth } from '@/lib/auth';
import type { EmailLogEntry, EmailLogStatus, PendingDomainEvent } from '@/lib/types';
import { Card } from '@/components/ui/Card';
import { Input } from '@/components/ui/Input';
import { Select } from '@/components/ui/Select';
import { Badge } from '@/components/ui/Badge';
import { EmptyState, ErrorState, Spinner } from '@/components/ui/EmptyState';
import { Button } from '@/components/ui/Button';

const PAGE_SIZE = 20;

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
                      <td className="max-w-xs px-4 py-2 text-xs text-status-danger">{e.error ?? '—'}</td>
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
