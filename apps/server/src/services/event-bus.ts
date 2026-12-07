import { EventEmitter } from 'node:events';

export interface RoundLogEvent {
  id: number;
  roundId: string;
  taskId: string;
  ts: string;
  level: 'info' | 'warn' | 'error';
  stage: string;
  message: string;
}

export interface RoundStatusEvent {
  roundId: string;
  taskId: string;
  status: string;
  currentStage: string;
  verdict?: string | null;
  durationMs?: number;
}

class ReviewEventBus extends EventEmitter {
  emitLog(event: RoundLogEvent): void {
    this.emit(`round:${event.roundId}:log`, event);
    this.emit('global:update', { type: 'log', taskId: event.taskId, roundId: event.roundId });
  }

  emitStatus(event: RoundStatusEvent): void {
    this.emit(`round:${event.roundId}:status`, event);
    this.emit('global:update', { type: 'status', ...event });
  }
}

export const eventBus = new ReviewEventBus();
eventBus.setMaxListeners(200);
