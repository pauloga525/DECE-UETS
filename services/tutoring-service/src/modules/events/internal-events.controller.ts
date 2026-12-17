import { Controller, ForbiddenException, Get, Headers, NotFoundException, Param } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiExcludeController } from '@nestjs/swagger';
import { timingSafeEqual } from 'crypto';
import { Public } from '../auth/decorators/public.decorator';
import { PrismaService } from '../../prisma/prisma.service';

/**
 * Solo servicio-a-servicio (secreto compartido); el gateway bloquea /internal/** hacia afuera.
 * El notification-service pide aquí un evento ya publicado para reenviar un correo que falló:
 * la bitácora de correos no guarda el cuerpo, pero el evento conserva la foto de la tutoría.
 */
@ApiExcludeController()
@Public()
@Controller('internal/events')
export class InternalEventsController {
  constructor(
    private config: ConfigService,
    private prisma: PrismaService,
  ) {}

  @Get(':id')
  async findOne(@Headers('x-internal-token') token: string | undefined, @Param('id') id: string) {
    const expected = this.config.get<string>('INTERNAL_SERVICE_TOKEN', '');
    const ok = !!expected && !!token && token.length === expected.length && timingSafeEqual(Buffer.from(token), Buffer.from(expected));
    if (!ok) throw new ForbiddenException();
    const event = await this.prisma.domainEvent.findUnique({ where: { id } });
    if (!event) throw new NotFoundException('Evento no encontrado');
    return {
      id: event.id,
      type: event.type,
      aggregateId: event.aggregateId,
      occurredAt: event.createdAt,
      payload: event.payload,
    };
  }
}
