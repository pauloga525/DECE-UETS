import { InAppNotification, OutgoingEmail } from '../domain/notification-plan';
import { DeceMember, TutoringEvent } from '../domain/tutoring-event';

/** Puertos de la capa de aplicación — implementados en infrastructure/. */

export type EmailDeliveryStatus = 'SENT' | 'LOGGED' | 'REDIRECTED';

export interface EmailSender {
  send(email: OutgoingEmail): Promise<EmailDeliveryStatus>;
}

export interface DeceDirectory {
  /** Equipo DECE que recibe avisos: coordinador(es) y psicólogos activos. */
  members(): Promise<DeceMember[]>;
}

export interface NotificationStore {
  /** Marca el evento como procesado; false si ya lo estaba (reintento del outbox). */
  claimEvent(eventId: string, type: string): Promise<boolean>;
  releaseEvent(eventId: string): Promise<void>;
  saveInApp(items: InAppNotification[]): Promise<void>;
  logEmail(entry: {
    eventId: string;
    eventType: string;
    audience: string;
    to: string;
    subject: string;
    status: EmailDeliveryStatus | 'FAILED';
    error?: string;
  }): Promise<void>;
}

export interface FailedEmailLog {
  id: string;
  eventId: string;
  audience: string;
  to: string;
  subject: string;
  status: string;
  attempts: number;
}

/** Bitácora de correos, para reenviar los no entregados. */
export interface EmailLogStore {
  findById(id: string): Promise<FailedEmailLog | null>;
  /** Más antiguos primero, con esos estados; excluye los ya intentados en este lote. */
  findByStatus(statuses: string[], limit: number, excludeIds: string[]): Promise<FailedEmailLog[]>;
  /** Los del mismo evento (misma tutoría y mismo aviso) con esos estados. */
  findByEvent(eventId: string, statuses: string[]): Promise<FailedEmailLog[]>;
  countByStatus(statuses: string[]): Promise<number>;
  recordAttempt(id: string, attempts: number, result: { status: EmailDeliveryStatus | 'FAILED'; error?: string | null }): Promise<void>;
}

/** Evento de tutorías ya publicado, pedido de nuevo al tutoring-service (fuente de verdad). */
export interface TutoringEventSource {
  find(eventId: string): Promise<TutoringEvent | null>;
}

export const EMAIL_SENDER = Symbol('EMAIL_SENDER');
export const DECE_DIRECTORY = Symbol('DECE_DIRECTORY');
export const NOTIFICATION_STORE = Symbol('NOTIFICATION_STORE');
export const EMAIL_LOG_STORE = Symbol('EMAIL_LOG_STORE');
export const TUTORING_EVENT_SOURCE = Symbol('TUTORING_EVENT_SOURCE');
