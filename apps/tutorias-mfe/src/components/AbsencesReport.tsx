'use client';

import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { api, downloadFile } from '@/lib/api';
import { Card, CardBody } from '@/components/ui/Card';
import { Input } from '@/components/ui/Input';
import { Button } from '@/components/ui/Button';
import { EmptyState, ErrorState, Spinner } from '@/components/ui/EmptyState';
import { Pagination, usePagination } from '@/components/ui/Pagination';

interface Row {
  enrollmentId: string;
  sessionId: string;
  student: string;
  identification: string;
  level: string;
  parallel: string;
  subject: string;
  teacher: string;
  date: string;
  startTime: string;
  endTime: string;
  justified: boolean;
  note: string | null;
  automatic: boolean;
}
interface Data {
  rows: Row[];
  total: number;
  students: number;
  withNote: number;
  automatic: number;
  byStudent: {
    student: string;
    identification: string;
    course: string;
    absences: number;
    withNote: number;
    /** A qué materias faltó y de qué docente (pedido 2026-11-25). */
    subjects: { subject: string; teacher: string; absences: number }[];
  }[];
}

interface StudentGroup {
  student: string;
  identification: string;
  course: string;
  absences: number;
  withNote: number;
  subjects: { subject: string; teacher: string; rows: Row[] }[];
}

const normalize = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const fmtDate = (d: string) =>
  new Intl.DateTimeFormat('es-EC', { weekday: 'short', day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' }).format(
    new Date(d),
  );

/**
 * Inasistencias de estudiantes (pedido 2026-11-24): quién no asistió a una tutoría que sí se dio,
 * con materia, docente, fecha y la observación que anotó el docente al tomar lista.
 * `query` son los filtros comunes del reporte (período, docente, materia, nivel, paralelo).
 */
export function AbsencesReport({ query }: { query: string }) {
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [search, setSearch] = useState('');
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState(false);
  const [downloading, setDownloading] = useState<'xlsx' | 'pdf' | null>(null);

  const fullQuery = [query, from && `from=${from}`, to && `to=${to}`].filter(Boolean).join('&');

  useEffect(() => {
    let stale = false;
    setData(null);
    setError(false);
    api
      .get<Data>(`/reports/absences?${fullQuery}`)
      .then((d) => !stale && setData(d))
      .catch(() => !stale && setError(true));
    return () => {
      stale = true;
    };
  }, [fullQuery]);

  async function download(type: 'xlsx' | 'pdf') {
    setDownloading(type);
    try {
      await downloadFile(`/reports/absences.${type}?${fullQuery}`, `inasistencias-estudiantes.${type}`);
    } finally {
      setDownloading(null);
    }
  }

  // Una sola tabla agrupada por estudiante (pedido 2026-11-25): cada materia+docente con las
  // fechas y la observación de cada falta. La búsqueda filtra las faltas antes de agrupar.
  const students = useMemo(() => {
    const words = normalize(search).split(/\s+/).filter(Boolean);
    const map = new Map<string, StudentGroup>();
    for (const r of data?.rows ?? []) {
      const hay = normalize(`${r.student} ${r.identification} ${r.subject} ${r.teacher}`);
      if (!words.every((w) => hay.includes(w))) continue;
      const g = map.get(r.identification) ?? {
        student: r.student,
        identification: r.identification,
        course: `${r.level} · ${r.parallel}`,
        absences: 0,
        withNote: 0,
        subjects: [],
      };
      g.absences++;
      if (r.note) g.withNote++;
      let subj = g.subjects.find((x) => x.subject === r.subject && x.teacher === r.teacher);
      if (!subj) {
        subj = { subject: r.subject, teacher: r.teacher, rows: [] };
        g.subjects.push(subj);
      }
      subj.rows.push(r);
      map.set(r.identification, g);
    }
    return [...map.values()]
      .map((g) => ({
        ...g,
        subjects: g.subjects
          .map((x) => ({ ...x, rows: [...x.rows].sort((a, b) => (a.date + a.startTime).localeCompare(b.date + b.startTime)) }))
          .sort((a, b) => b.rows.length - a.rows.length || a.subject.localeCompare(b.subject, 'es')),
      }))
      .sort((a, b) => b.absences - a.absences || a.student.localeCompare(b.student, 'es'));
  }, [data, search]);
  const shown = students.reduce((n, g) => n + g.absences, 0);
  const pg = usePagination(students, 20);

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-end gap-3">
        <Input label="Desde" type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
        <Input label="Hasta" type="date" value={to} onChange={(e) => setTo(e.target.value)} />
        <Input
          label="Buscar"
          placeholder="Estudiante, cédula, materia o docente…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <div className="ml-auto flex gap-2">
          <Button variant="secondary" disabled={!data?.total || !!downloading} onClick={() => download('xlsx')}>
            {downloading === 'xlsx' ? 'Generando…' : 'Excel'}
          </Button>
          <Button disabled={!data?.total || !!downloading} onClick={() => download('pdf')}>
            {downloading === 'pdf' ? 'Generando…' : 'PDF'}
          </Button>
        </div>
      </div>

      {error && <ErrorState title="No se pudo generar el reporte" />}
      {!error && !data && <Spinner />}
      {data && (
        <>
          <div className="mb-6 grid grid-cols-2 gap-4 md:grid-cols-4">
            {(
              [
                ['Inasistencias', data.total, 'text-status-danger'],
                ['Estudiantes', data.students, 'text-ink'],
                ['Con observación del docente', data.withNote, 'text-ink'],
                ['Sin lista (marcadas por el sistema)', data.automatic, 'text-ink-soft'],
              ] as const
            ).map(([label, value, cls]) => (
              <Card key={label}>
                <CardBody>
                  <div className={`font-mono text-2xl font-medium ${cls}`}>{value}</div>
                  <div className="text-xs text-ink-soft">{label}</div>
                </CardBody>
              </Card>
            ))}
          </div>
          <p className="mb-6 text-xs text-ink-soft">
            Solo tutorías que sí se realizaron. &ldquo;Sin lista&rdquo;: el docente no tomó lista y el sistema marcó
            ausentes a los estudiantes al cerrar la tutoría.
          </p>

          {data.total === 0 ? (
            <EmptyState title="No hay inasistencias con estos filtros." />
          ) : (
            <>
              <h3 className="mb-2 text-sm font-medium">
                {students.length} estudiante(s) · {shown} inasistencia(s)
              </h3>
              <Card>
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead className="bg-white font-mono text-[11px] uppercase tracking-wide text-ink-soft">
                      <tr className="border-b border-line">
                        <th className="px-4 py-2 text-left">Estudiante</th>
                        <th className="px-4 py-2 text-left">Materia · docente · fechas y observación</th>
                        <th className="px-4 py-2 text-center">Faltas</th>
                        <th className="px-4 py-2 text-center">Con observación</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-line">
                      {pg.pageItems.map((g) => (
                        <tr key={g.identification} className="align-top">
                          <td className="w-64 px-4 py-3">
                            <span className="font-medium">{g.student}</span>
                            <span className="block font-mono text-xs text-ink-soft">{g.identification}</span>
                            <span className="block text-xs text-ink-soft">{g.course}</span>
                          </td>
                          <td className="px-4 py-3">
                            <ul className="flex flex-col gap-3">
                              {g.subjects.map((x) => (
                                <li key={`${x.subject}|${x.teacher}`}>
                                  <span className="font-medium">{x.subject}</span>
                                  {x.rows.length > 1 && (
                                    <span className="ml-1 font-mono text-xs text-status-danger">×{x.rows.length}</span>
                                  )}
                                  <span className="block text-xs text-ink-soft">{x.teacher}</span>
                                  <ul className="mt-1 flex flex-col gap-0.5 border-l-2 border-line pl-2 text-xs">
                                    {x.rows.map((r) => (
                                      <li key={r.enrollmentId}>
                                        <Link href={`/sesiones/${r.sessionId}`} className="capitalize text-accent-ink hover:underline">
                                          {fmtDate(r.date)} · {r.startTime}–{r.endTime}
                                        </Link>
                                        <span className="text-ink-soft"> — </span>
                                        {r.justified && <span className="mr-1 font-medium text-accent-ink">Justificada.</span>}
                                        {r.note ? (
                                          <span className="whitespace-pre-line">{r.note}</span>
                                        ) : (
                                          <span className="italic text-ink-soft">
                                            {r.automatic ? 'El docente no tomó lista' : 'Sin observación'}
                                          </span>
                                        )}
                                      </li>
                                    ))}
                                  </ul>
                                </li>
                              ))}
                            </ul>
                          </td>
                          <td className="px-4 py-3 text-center font-mono text-status-danger">{g.absences}</td>
                          <td className="px-4 py-3 text-center font-mono">{g.withNote}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </Card>
              <Pagination {...pg} />
            </>
          )}
        </>
      )}
    </div>
  );
}
