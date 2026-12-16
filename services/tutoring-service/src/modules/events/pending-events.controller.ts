import { Controller, Get } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { UserRole } from '@prisma/client';
import { Roles } from '../auth/decorators/roles.decorator';
import { PrismaService } from '../../prisma/prisma.service';

interface EventPayload {
  session?: { subject?: string; date?: string };
  teacher?: { name?: string };
}

/**
 * Avisos que el outbox todavía no logró entregar al notification-service (Admin). Mientras
 * estén aquí no se ha enviado ningún correo de ellos; el worker los sigue reintentando.
 */
@ApiTags('events')
@ApiBearerAuth()
@Roles(UserRole.ADMIN)
@Controller('events')
export class PendingEventsController {
  constructor(private prisma: PrismaService) {}

  @Get('pending')
  @ApiOperation({ summary: 'Eventos de correo aún no entregados al servicio de notificaciones (Admin)' })
  async pending() {
    const events = await this.prisma.domainEvent.findMany({
      where: { publishedAt: null },
      orderBy: { createdAt: 'asc' },
      take: 200,
    });
    return events.map((e) => {
      const p = e.payload as EventPayload;
      return {
        id: e.id,
        type: e.type,
        createdAt: e.createdAt,
        attempts: e.attempts,
        nextAttemptAt: e.nextAttemptAt,
        lastError: e.lastError,
        subject: p?.session?.subject ?? null,
        date: p?.session?.date ?? null,
        teacher: p?.teacher?.name ?? null,
      };
    });
  }
}
