import {
  Body,
  CanActivate,
  ConflictException,
  Controller,
  ExecutionContext,
  ForbiddenException,
  Get,
  Headers,
  HttpCode,
  Inject,
  Injectable,
  NotFoundException,
  Param,
  Post,
  Query,
  UnauthorizedException,
  UseGuards,
  createParamDecorator,
} from '@nestjs/common';
import { ApiBearerAuth, ApiExcludeEndpoint, ApiOperation, ApiTags } from '@nestjs/swagger';
import { timingSafeEqual } from 'crypto';
import { HandleTutoringEvent } from '../../application/handle-tutoring-event';
import { ResendFailedEmails } from '../../application/resend-failed-emails';
import { TutoringEvent } from '../../domain/tutoring-event';
import { APP_CONFIG, AppConfig } from '../../infrastructure/config/app-config';
import { IdentitySessionClient, SessionUser } from '../../infrastructure/identity/identity-client';
import { PrismaService } from '../../infrastructure/persistence/prisma-notification.store';

// ── Autenticación de usuarios (campana) ─────────────────────────────────────────────────
@Injectable()
export class UserSessionGuard implements CanActivate {
  constructor(private sessions: IdentitySessionClient) {}

  async canActivate(ctx: ExecutionContext) {
    const req = ctx.switchToHttp().getRequest();
    const [scheme, token] = (req.headers.authorization ?? '').split(' ');
    if (scheme?.toLowerCase() !== 'bearer' || !token) throw new UnauthorizedException('Sesión inválida o expirada');
    const user = await this.sessions.resolve(token);
    if (!user) throw new UnauthorizedException('Sesión inválida o expirada');
    req.user = user;
    return true;
  }
}

const CurrentUser = createParamDecorator((_d: unknown, ctx: ExecutionContext): SessionUser => ctx.switchToHttp().getRequest().user);

/** Notificaciones dentro del sistema (campana del portal) — cada usuario ve solo las suyas. */
@ApiTags('notifications')
@ApiBearerAuth()
@UseGuards(UserSessionGuard)
@Controller('notifications')
export class NotificationsController {
  constructor(private prisma: PrismaService) {}

  @Get()
  @ApiOperation({ summary: 'Mis notificaciones más recientes y el total sin leer' })
  async mine(@CurrentUser() user: SessionUser, @Query('limit') limit?: string) {
    const take = Math.min(Number(limit) || 20, 100);
    const [items, unread] = await Promise.all([
      this.prisma.notification.findMany({ where: { userId: user.id }, orderBy: { createdAt: 'desc' }, take }),
      this.prisma.notification.count({ where: { userId: user.id, isRead: false } }),
    ]);
    return { items, unread };
  }

  @Post(':id/read')
  @HttpCode(200)
  async read(@CurrentUser() user: SessionUser, @Param('id') id: string) {
    await this.prisma.notification.updateMany({ where: { id, userId: user.id }, data: { isRead: true } });
    return { success: true };
  }

  @Post('read-all')
  @HttpCode(200)
  async readAll(@CurrentUser() user: SessionUser) {
    await this.prisma.notification.updateMany({ where: { userId: user.id, isRead: false }, data: { isRead: true } });
    return { success: true };
  }
}

const EMAIL_STATUSES = ['SENT', 'LOGGED', 'REDIRECTED', 'FAILED'];

/** Bitácora de correos (Admin): qué salió, qué falló y por qué. Solo lectura. */
@ApiTags('email-logs')
@ApiBearerAuth()
@UseGuards(UserSessionGuard)
@Controller('email-logs')
export class EmailLogsController {
  constructor(
    private prisma: PrismaService,
    private resend: ResendFailedEmails,
  ) {}

  private assertAdmin(user: SessionUser) {
    if (user.role !== 'ADMIN') throw new ForbiddenException('Solo el administrador puede ver la bitácora de correos');
  }

  @Get()
  @ApiOperation({ summary: 'Correos enviados o fallidos, paginado, con totales por estado (Admin)' })
  async list(
    @CurrentUser() user: SessionUser,
    @Query('status') status?: string,
    @Query('q') q?: string,
    @Query('skip') skip?: string,
    @Query('take') take?: string,
  ) {
    this.assertAdmin(user);
    const search = q?.trim();
    const where = {
      ...(status && EMAIL_STATUSES.includes(status) && { status }),
      ...(search && {
        OR: [
          { to: { contains: search, mode: 'insensitive' as const } },
          { subject: { contains: search, mode: 'insensitive' as const } },
        ],
      }),
    };
    const [items, total, byStatus] = await Promise.all([
      this.prisma.emailLog.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: Math.max(Number(skip) || 0, 0),
        take: Math.min(Number(take) || 20, 100),
      }),
      this.prisma.emailLog.count({ where }),
      this.prisma.emailLog.groupBy({ by: ['status'], _count: { _all: true } }),
    ]);
    const counts = Object.fromEntries(byStatus.map((g) => [g.status, g._count._all]));
    return { items, total, counts };
  }

  @Get('resend-status')
  @ApiOperation({ summary: 'Avance del reenvío masivo de correos fallidos (Admin)' })
  resendStatus(@CurrentUser() user: SessionUser) {
    this.assertAdmin(user);
    return this.resend.status();
  }

  @Post('resend-failed')
  @HttpCode(202)
  @ApiOperation({ summary: 'Reenviar en segundo plano los correos fallidos: un bloque (limit) o todos (Admin)' })
  async resendFailed(@CurrentUser() user: SessionUser, @Body() body: { limit?: number | null }) {
    this.assertAdmin(user);
    const limit = body?.limit == null ? null : Math.min(Math.max(Math.floor(Number(body.limit)) || 0, 1), 1000);
    const started = await this.resend.startBatch(limit);
    if (!started) throw new ConflictException('Ya hay un reenvío en curso. Espera a que termine.');
    return this.resend.status();
  }

  @Post(':id/resend')
  @HttpCode(200)
  @ApiOperation({ summary: 'Reenviar un correo fallido de la bitácora (Admin)' })
  async resendOne(@CurrentUser() user: SessionUser, @Param('id') id: string) {
    this.assertAdmin(user);
    if (this.resend.status().running) throw new ConflictException('Hay un reenvío masivo en curso. Espera a que termine.');
    const result = await this.resend.one(id);
    if (!result) throw new NotFoundException('Correo no encontrado en la bitácora');
    return result;
  }
}

// ── Entrada de eventos de otros microservicios ──────────────────────────────────────────
/**
 * Solo servicio-a-servicio (secreto compartido); el gateway bloquea /internal/** hacia afuera.
 */
@Controller('internal')
export class InternalEventsController {
  constructor(
    @Inject(APP_CONFIG) private config: AppConfig,
    private handle: HandleTutoringEvent,
  ) {}

  @Post('events')
  @HttpCode(200)
  @ApiExcludeEndpoint()
  receive(@Headers('x-internal-token') token: string | undefined, @Body() event: TutoringEvent) {
    const expected = this.config.internalServiceToken;
    const ok = !!expected && !!token && token.length === expected.length && timingSafeEqual(Buffer.from(token), Buffer.from(expected));
    if (!ok) throw new ForbiddenException();
    if (!event?.id || !event?.type?.startsWith('tutoring.') || !event.payload?.session) {
      throw new ForbiddenException('Evento no reconocido');
    }
    return this.handle.execute(event);
  }

  @Get('health')
  @ApiExcludeEndpoint()
  health() {
    return { status: 'ok', service: 'notification-service', mailMode: this.config.mail.mode };
  }
}
