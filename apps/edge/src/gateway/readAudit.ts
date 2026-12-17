import { ATTR_REASON } from "@azx-pbc/shared/telemetry";
import { instruments } from "../telemetry.js";
import type { GatewayCallRecord } from "./usage.js";

export type AuditRow = GatewayCallRecord & { createdAt?: Date };
const batchSize = 100;

function dropped(reason: "capacity" | "insert_failed", count: number) {
  instruments().auditDrops.add(count, { [ATTR_REASON]: reason });
}

export class ReadAuditBuffer {
  private pending: AuditRow[] = [];
  private inFlight = 0;
  private timer?: NodeJS.Timeout;
  private flushing?: Promise<void>;

  constructor(private readonly insert: (rows: AuditRow[]) => Promise<void>) {}

  enqueue(call: GatewayCallRecord) {
    if (this.pending.length + this.inFlight >= 1000) {
      dropped("capacity", 1);
      return;
    }
    this.pending.push({ ...call, createdAt: new Date() });
    if (this.pending.length >= batchSize) {
      this.flush();
    } else if (!this.timer) {
      this.timer = setTimeout(() => this.flush(), 1000);
      this.timer.unref();
    }
  }

  private flush() {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.flushing) return;
    this.flushing = this.drain().finally(() => {
      this.flushing = undefined;
      if (this.pending.length && !this.timer) this.flush();
    });
  }

  private async drain() {
    const batch = this.pending.splice(0, batchSize);
    this.inFlight = batch.length;
    const groups = new Map<string, AuditRow[]>();
    for (const row of batch) {
      const key = row.env + ":" + row.appId;
      const group = groups.get(key);
      if (group) group.push(row);
      else groups.set(key, [row]);
    }
    for (const rows of groups.values()) {
      try {
        await this.insert(rows);
      } catch {
        // A failed commit acknowledgement can still mean the rows landed.
        // Retrying with fresh IDs would duplicate the audit history.
        dropped("insert_failed", rows.length);
      } finally {
        this.inFlight -= rows.length;
      }
    }
  }

  async close() {
    while (this.pending.length || this.flushing) {
      this.flush();
      await this.flushing;
    }
  }
}
