import { OutgoingEmail, planNotifications, PlanContext } from '../domain/notification-plan';
import { TutoringEvent } from '../domain/tutoring-event';
import { DeceDirectory, EmailLogStore, EmailSender, FailedEmailLog, TutoringEventSource } from './ports';

/** Correos que nunca llegaron a su destinatario real. */
export const UNDELIVERED_STATUSES = ['FAILED', 'REDIRECTED', 'LOGGED'] as const;
export type UndeliveredStatus = (typeof UNDELIVERED_STATUSES)[number];

export type ResendResult = {
  id: string;
  status: 'SENT' | 'LOGGED' | 'REDIRECTED' | 'FAILED';
  error?: string;
  to?: string;
  audience?: string;
};

export interface ResendSummary {
  /** Correos no entregados de ese aviso que había por reenviar. */
  total: number;
  sent: number;
  failed: number;
  /** No intentados porque el SMTP rechazó las credenciales o se llegó al límite diario. */
  skipped: number;
  results: ResendResult[];
}

export interface ResendJobState {
  running: boolean;
  /** Estados que se reenvían en este lote. */
  statuses: UndeliveredStatus[];
  /** Correos que se intentan en este lote. */
  total: number;
  done: number;
  sent: number;
  failed: number;
  /** El lote se detuvo antes de terminar (credenciales SMTP rechazadas, límite diario de Gmail). */
  stoppedReason: string | null;
  startedAt: string | null;
  finishedAt: string | null;
}

/** Credenciales SMTP rechazadas: no tiene sentido seguir intentando el resto del lote. */
export function isAuthError(e: unknown) {
  const err = e as { code?: string; responseCode?: number; message?: string };
  return err?.code === 'EAUTH' || err?.responseCode === 535 || /\b535\b|Invalid login/i.test(err?.message ?? '');
}

/** Límite de envío de Gmail/Workspace alcanzado (~2.000 por día): hay que esperar. */
export function isQuotaError(e: unknown) {
  const msg = (e as { message?: string })?.message ?? '';
  return /5\.4\.5|sending limit|sending quota|rate limit|too many messages|4\.7\.28|5\.7\.28/i.test(msg);
}

class StopBatch extends Error {
  constructor(
    message: string,
    public reason: string,
  ) {
    super(message);
  }
}

/**
 * Reenvío de correos no entregados (pedidos 2026-12-17). La bitácora no guarda el cuerpo del
 * correo: se pide el evento original al tutoring-service, se vuelve a armar el plan de
 * notificaciones y se envía SOLO el correo de ese destinatario (docente, representante o DECE).
 * La fila de la bitácora se actualiza (estado, error, intentos); la campana no se repite.
 * "No entregado" = fallido, redirigido a la casilla de prueba o simulado (modo log).
 */
export class ResendFailedEmails {
  private state: ResendJobState = {
    running: false,
    statuses: ['FAILED'],
    total: 0,
    done: 0,
    sent: 0,
    failed: 0,
    stoppedReason: null,
    startedAt: null,
    finishedAt: null,
  };

  constructor(
    private logs: EmailLogStore,
    private events: TutoringEventSource,
    private sender: EmailSender,
    private directory: DeceDirectory,
    private ctx: Omit<PlanContext, 'sequence'>,
  ) {}

  status(): ResendJobState {
    return { ...this.state };
  }

  private async rebuild(log: FailedEmailLog, cache: Map<string, TutoringEvent | null>): Promise<OutgoingEmail> {
    if (!cache.has(log.eventId)) cache.set(log.eventId, await this.events.find(log.eventId));
    const event = cache.get(log.eventId);
    if (!event) throw new Error('El evento original ya no existe en tutorías (¿se eliminó la tutoría?).');
    const plan = planNotifications(event, await this.directory.members(), {
      ...this.ctx,
      sequence: Math.floor(new Date(event.occurredAt).getTime() / 1000),
    });
    const to = log.to.toLowerCase();
    const candidates = plan.emails.filter((e) => e.to.toLowerCase() === to && e.audience === log.audience);
    const email = candidates.find((e) => e.subject === log.subject) ?? candidates[0];
    if (!email) throw new Error('Ese destinatario ya no recibe este correo (p. ej. se desactivó su aviso o cambió su correo).');
    return email;
  }

  /** Intenta un correo. Lanza StopBatch si no tiene sentido seguir con los demás. */
  private async attempt(log: FailedEmailLog, cache: Map<string, TutoringEvent | null>): Promise<ResendResult> {
    const attempts = log.attempts + 1;
    let email: OutgoingEmail;
    try {
      email = await this.rebuild(log, cache);
    } catch (e) {
      const error = (e as Error).message.slice(0, 500);
      await this.logs.recordAttempt(log.id, attempts, { status: 'FAILED', error });
      return { id: log.id, status: 'FAILED', error };
    }
    try {
      const status = await this.sender.send(email);
      await this.logs.recordAttempt(log.id, attempts, { status });
      return { id: log.id, status };
    } catch (e) {
      const error = (e as Error).message.slice(0, 500);
      if (isQuotaError(e)) {
        // No se marca como fallido: el correo queda en su estado anterior para el próximo intento.
        throw new StopBatch(
          error,
          `Gmail llegó al límite de envíos del día; se detuvo el reenvío. Continúa mañana con el resto. (${error})`,
        );
      }
      await this.logs.recordAttempt(log.id, attempts, { status: 'FAILED', error });
      if (isAuthError(e)) {
        throw new StopBatch(
          error,
          `El servidor de correo rechazó el usuario o la contraseña SMTP; se detuvo el reenvío. Corrige SMTP_USER / SMTP_PASS y vuelve a intentarlo. (${error})`,
        );
      }
      return { id: log.id, status: 'FAILED', error };
    }
  }

  /**
   * Reenvía los correos no entregados del mismo aviso que esa fila (pedido 2026-12-17: el DECE
   * notifica al docente y a los representantes, así que el reenvío cubre a todos los que no lo
   * recibieron). A quien ya lo recibió no se le duplica.
   */
  async forEventOf(logId: string, statuses: readonly UndeliveredStatus[] = UNDELIVERED_STATUSES): Promise<ResendSummary | null> {
    const log = await this.logs.findById(logId);
    if (!log) return null;
    const pending = await this.logs.findByEvent(log.eventId, [...statuses]);
    const results: ResendResult[] = [];
    const cache = new Map<string, TutoringEvent | null>();
    for (const item of pending) {
      try {
        results.push({ ...(await this.attempt(item, cache)), to: item.to, audience: item.audience });
      } catch (e) {
        results.push({
          id: item.id,
          status: 'FAILED',
          error: e instanceof StopBatch ? e.reason : (e as Error).message,
          to: item.to,
          audience: item.audience,
        });
        break;
      }
    }
    return {
      total: pending.length,
      sent: results.filter((r) => r.status !== 'FAILED').length,
      failed: results.filter((r) => r.status === 'FAILED').length,
      skipped: pending.length - results.length,
      results,
    };
  }

  /**
   * Arranca en segundo plano el reenvío de los no entregados más antiguos (hasta `limit`;
   * null = todos). Devuelve false si ya hay un lote corriendo.
   */
  async startBatch(limit: number | null, statuses: readonly UndeliveredStatus[] = ['FAILED']): Promise<boolean> {
    if (this.state.running) return false;
    const pending = await this.logs.countByStatus([...statuses]);
    this.state = {
      running: true,
      statuses: [...statuses],
      total: limit === null ? pending : Math.min(limit, pending),
      done: 0,
      sent: 0,
      failed: 0,
      stoppedReason: null,
      startedAt: new Date().toISOString(),
      finishedAt: null,
    };
    void this.runBatch().finally(() => {
      this.state.running = false;
      this.state.finishedAt = new Date().toISOString();
    });
    return true;
  }

  private async runBatch() {
    const cache = new Map<string, TutoringEvent | null>();
    const tried: string[] = [];
    try {
      while (this.state.done < this.state.total) {
        const chunk = await this.logs.findByStatus(this.state.statuses, Math.min(50, this.state.total - this.state.done), tried);
        if (!chunk.length) break;
        for (const log of chunk) {
          tried.push(log.id);
          const r = await this.attempt(log, cache);
          this.state.done++;
          if (r.status === 'FAILED') this.state.failed++;
          else this.state.sent++;
        }
      }
    } catch (e) {
      if (e instanceof StopBatch) {
        if (!/límite de envíos/.test(e.reason)) {
          this.state.done++;
          this.state.failed++;
        }
        this.state.stoppedReason = e.reason;
      } else {
        this.state.stoppedReason = (e as Error).message;
      }
    }
  }
}
