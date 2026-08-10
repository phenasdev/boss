import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  readdirSync,
} from "node:fs";
import { join } from "node:path";
import type { OutboxItem } from "../protocol/types.js";

/**
 * Per-owner append-only outbox with at-least-once delivery and explicit
 * ack cursors. Items and cursors persist under `<stateDir>/outbox/`.
 */
export class Outbox {
  private items: OutboxItem[] = [];
  private cursors = new Map<string, number>();
  private nextSeq = 1;
  private waiters: Array<() => void> = [];

  constructor(private readonly stateDir: string) {
    mkdirSync(this.outboxDir(), { recursive: true });
    this.loadState();
  }

  private outboxDir(): string {
    return join(this.stateDir, "outbox");
  }

  private itemsFile(): string {
    return join(this.outboxDir(), "items.jsonl");
  }

  private cursorFile(owner: string): string {
    const safe = Buffer.from(owner, "utf8").toString("base64url");
    return join(this.outboxDir(), `cursor-${safe}.json`);
  }

  private loadState(): void {
    if (existsSync(this.itemsFile())) {
      for (const line of readFileSync(this.itemsFile(), "utf8").split("\n")) {
        if (!line.trim()) continue;
        try {
          const item = JSON.parse(line) as OutboxItem & { owner: string };
          this.items.push(item);
          if (item.seq >= this.nextSeq) this.nextSeq = item.seq + 1;
        } catch {
          // Corrupt line: skip. Items are audit-logged in events.jsonl too.
        }
      }
    }
    for (const f of readdirSync(this.outboxDir())) {
      const m = /^cursor-(.+)\.json$/.exec(f);
      if (!m || m[1] === undefined) continue;
      const owner = Buffer.from(m[1], "base64url").toString("utf8");
      try {
        const data = JSON.parse(
          readFileSync(join(this.outboxDir(), f), "utf8"),
        ) as { through: number };
        this.cursors.set(owner, data.through);
      } catch {
        // Missing/corrupt cursor: deliver from the start (at-least-once).
      }
    }
  }

  /** Append an item for an owner. Returns the assigned seq. */
  push(owner: string, item: Omit<OutboxItem, "seq">): OutboxItem {
    const stored: OutboxItem & { owner: string } = {
      ...item,
      seq: this.nextSeq++,
      owner,
    };
    this.items.push(stored);
    mkdirSync(this.outboxDir(), { recursive: true });
    appendFileSync(this.itemsFile(), JSON.stringify(stored) + "\n");
    const waiters = this.waiters;
    this.waiters = [];
    for (const w of waiters) w();
    return stored;
  }

  /** Undelivered items for an owner (above its ack cursor). */
  pending(owner: string, sessionId?: string): OutboxItem[] {
    const cursor = this.cursors.get(owner) ?? 0;
    return this.items
      .filter(
        (i) =>
          (i as OutboxItem & { owner: string }).owner === owner &&
          i.seq > cursor &&
          (sessionId === undefined || i.sessionId === sessionId),
      )
      .map((i) => this.strip(i));
  }

  /** Latest pending item for a specific session (for the human-turn gate). */
  latestPendingForSession(owner: string, sessionId: string): OutboxItem | null {
    const pend = this.pending(owner, sessionId);
    return pend.length > 0 ? (pend[pend.length - 1] ?? null) : null;
  }

  ack(owner: string, through: number): void {
    const current = this.cursors.get(owner) ?? 0;
    const next = Math.max(current, through);
    this.cursors.set(owner, next);
    writeFileSync(this.cursorFile(owner), JSON.stringify({ through: next }));
  }

  /** Resolves when any new item is pushed (or immediately if pending). */
  async waitForItems(
    owner: string,
    timeoutMs: number,
    sessionId?: string,
  ): Promise<OutboxItem[]> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const pend = this.pending(owner, sessionId);
      if (pend.length > 0) return pend;
      const remaining = deadline - Date.now();
      if (remaining <= 0) return [];
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, remaining);
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  private strip(item: OutboxItem): OutboxItem {
    const { seq, sessionId, agent, ts, kind, authority, unlockedAtHumanTurn, text, request, error } =
      item;
    return { seq, sessionId, agent, ts, kind, authority, unlockedAtHumanTurn, text, request, error };
  }
}
