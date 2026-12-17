import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';
import { EmailDeliveryStatus, EmailLogStore, NotificationStore } from '../../application/ports';
import { InAppNotification } from '../../domain/notification-plan';

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  async onModuleInit() {
    await this.$connect();
  }
  async onModuleDestroy() {
    await this.$disconnect();
  }
}

export class PrismaNotificationStore implements NotificationStore {
  constructor(private prisma: PrismaService) {}

  async claimEvent(eventId: string, type: string) {
    try {
      await this.prisma.processedEvent.create({ data: { id: eventId, type } });
      return true;
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') return false;
      throw e;
    }
  }

  async releaseEvent(eventId: string) {
    await this.prisma.processedEvent.deleteMany({ where: { id: eventId } });
  }

  async saveInApp(items: InAppNotification[]) {
    if (items.length) await this.prisma.notification.createMany({ data: items });
  }

  async logEmail(entry: Parameters<NotificationStore['logEmail']>[0]) {
    await this.prisma.emailLog.create({ data: entry });
  }
}

const FAILED_SELECT = { id: true, eventId: true, audience: true, to: true, subject: true, status: true, attempts: true };

export class PrismaEmailLogStore implements EmailLogStore {
  constructor(private prisma: PrismaService) {}

  findById(id: string) {
    return this.prisma.emailLog.findUnique({ where: { id }, select: FAILED_SELECT });
  }

  findByStatus(statuses: string[], limit: number, excludeIds: string[]) {
    return this.prisma.emailLog.findMany({
      where: { status: { in: statuses }, ...(excludeIds.length && { id: { notIn: excludeIds } }) },
      orderBy: { createdAt: 'asc' },
      take: limit,
      select: FAILED_SELECT,
    });
  }

  findByEvent(eventId: string, statuses: string[]) {
    return this.prisma.emailLog.findMany({
      where: { eventId, status: { in: statuses } },
      orderBy: { createdAt: 'asc' },
      select: FAILED_SELECT,
    });
  }

  countByStatus(statuses: string[]) {
    return this.prisma.emailLog.count({ where: { status: { in: statuses } } });
  }

  async recordAttempt(id: string, attempts: number, result: { status: EmailDeliveryStatus | 'FAILED'; error?: string | null }) {
    await this.prisma.emailLog.update({
      where: { id },
      data: { status: result.status, error: result.error ?? null, attempts, lastAttemptAt: new Date() },
    });
  }
}
