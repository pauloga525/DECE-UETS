import { OutgoingEmail, planNotifications, PlanContext } from '../domain/notification-plan';
import { TutoringEvent } from '../domain/tutoring-event';
import { DeceDirectory, EmailLogStore, EmailSender, FailedEmailLog, TutoringEventSource } from './ports';

export type ResendResult = { id: string; status: 'SENT' | 'LOGGED' | 'REDIRECTED' | 'FAILED'; error?: string };

export interface ResendJobState {
  running: boolean;
  /** Correos que se intentan en este lote. */
  total: number;
  done: number;
  sent: number;
  failed: number;
  /** El lote se detuvo antes de terminar (p. ej. credenciales SMTP rechazadas). */
  stoppedReason: string | null;
  startedAt: string | null;
  finishedAt: string | null;
}

/** Credenciales SMTP rechazadas: no tiene sentido seguir intentando el resto del lote. */
export function isAuthError(e: unknown) {
  const err = e as { code?: string; responseCode?: number; message?: string };
  return err?.code === 'EAUTH' || err?.responseCode === 535 || /\b535\b|Invalid login/i.test(err?.message ?? '');
}

/**
 * Reenvío de correos fallidos (pedido 2026-12-17). La bitácora no guarda el cuerpo del correo:
 * se pide el evento original al tutoring-service, se vuelve a armar el plan de notificaciones y
 * se envía SOLO el correo de ese destinatario. La fila de la bitácora se actualiza (estado,
 * error, intentos); las notificaciones de la campana no se repiten.
 */
export class ResendFailedEmails {
  private state: ResendJobState = {
    running: false,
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
      await this.logs.recordAttempt(log.id, attempts, { status: 'FAILED', error });
      if (isAuthError(e)) throw Object.assign(new Error(error), { auth: true });
      return { id: log.id, status: 'FAILED', error };
    }
  }

  /** Reenvía un correo fallido de la bitácora. */
  async one(logId: string): Promise<ResendResult | null> {
    const log = await this.logs.findById(logId);
    if (!log) return null;
    if (log.status !== 'FAILED') return { id: log.id, status: log.status as ResendResult['status'] };
    try {
      return await this.attempt(log, new Map());
    } catch (e) {
      return { id: log.id, status: 'FAILED', error: (e as Error).message };
    }
  }

  /**
   * Arranca en segundo plano el reenvío de los fallidos más antiguos (hasta `limit`; null = todos).
   * Devuelve false si ya hay un lote corriendo.
   */
  async startBatch(limit: number | null): Promise<boolean> {
    if (this.state.running) return false;
    const pending = await this.logs.countFailed();
    this.state = {
      running: true,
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
        const chunk = await this.logs.findFailed(Math.min(50, this.state.total - this.state.done), tried);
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
      this.state.done++;
      this.state.failed++;
      this.state.stoppedReason = (e as { auth?: boolean }).auth
        ? `El servidor de correo rechazó el usuario o la contraseña SMTP; se detuvo el reenvío. Corrige SMTP_USER / SMTP_PASS y vuelve a intentarlo. (${(e as Error).message})`
        : (e as Error).message;
    }
  }
}
