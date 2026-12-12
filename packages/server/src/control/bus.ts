// ダッシュボードへのドメインイベント配信（SSE の元）。連番つきリングバッファ
import type { DomainEvent } from "@ringi/core";

export class EventBus {
  private readonly capacity: number;
  private nextId = 1;
  private buffer: { id: number; event: DomainEvent }[] = [];
  private listeners = new Set<(id: number, ev: DomainEvent) => void>();

  constructor(capacity = 1000) {
    this.capacity = capacity;
  }

  /** 1から始まる連番を返し、購読者を同期的に呼ぶ。容量を超えたら古いものから捨てる */
  publish(ev: DomainEvent): number {
    const id = this.nextId++;
    this.buffer.push({ id, event: ev });
    if (this.buffer.length > this.capacity) this.buffer.shift();
    for (const fn of this.listeners) fn(id, ev);
    return id;
  }

  /** id より大きいものを古い順に。捨てた分は返らない */
  since(id: number): { id: number; event: DomainEvent }[] {
    return this.buffer.filter((e) => e.id > id);
  }

  subscribe(fn: (id: number, ev: DomainEvent) => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }
}
