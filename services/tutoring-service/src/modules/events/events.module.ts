import { Global, Module } from '@nestjs/common';
import { OutboxPublisherWorker } from './outbox-publisher.worker';
import { PendingEventsController } from './pending-events.controller';

@Global()
@Module({ providers: [OutboxPublisherWorker], controllers: [PendingEventsController] })
export class EventsModule {}
