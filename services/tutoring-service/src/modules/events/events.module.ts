import { Global, Module } from '@nestjs/common';
import { InternalEventsController } from './internal-events.controller';
import { OutboxPublisherWorker } from './outbox-publisher.worker';
import { PendingEventsController } from './pending-events.controller';

@Global()
@Module({ providers: [OutboxPublisherWorker], controllers: [PendingEventsController, InternalEventsController] })
export class EventsModule {}
