import { ATTR_OUTCOME } from "@azx-pbc/shared/telemetry";
import { instruments } from "../telemetry.js";
import type { Session, SessionStore } from "./sessions.js";

interface Entry {
  lookup: Promise<Session | null>;
  until: number;
  pending: boolean;
}

// Bound pending lookups too: arbitrary cookie values must not grow the map.
// Eviction only costs another lookup.
const MAX_ENTRIES = 4096;

export function makeAssetLookup(store: SessionStore) {
  const cacheKey = (hash: string, appId: string) => appId + ":" + hash;
  const entries = new Map<string, Entry>();
  const lookup = async (hash: string, appId: string, mode: "document" | "asset") => {
    const key = cacheKey(hash, appId);
    const now = Date.now();
    const existing = entries.get(key);
    if (mode === "asset" && existing && existing.until > now) {
      instruments().assetSessions.add(1, { [ATTR_OUTCOME]: existing.pending ? "joined" : "hit" });
      const session = await existing.lookup;
      return session && session.expiresAt.getTime() > Date.now() ? session : null;
    }

    instruments().assetSessions.add(1, {
      [ATTR_OUTCOME]: mode === "document" ? "document" : "miss",
    });
    entries.delete(key);
    if (entries.size >= MAX_ENTRIES) entries.delete(entries.keys().next().value!);
    // Start the window before I/O so a slow query cannot extend revocation lag.
    const entry = { lookup: store.lookup(hash, appId), until: now + 5000, pending: true };
    entries.set(key, entry);
    try {
      const session = await entry.lookup;
      if (!session || session.expiresAt.getTime() <= Date.now()) return null;
      entry.until = Math.min(entry.until, session.expiresAt.getTime());
      entry.pending = false;
      return session;
    } finally {
      // A newer navigation may already have replaced this promise.
      if (entry.pending && entries.get(key) === entry) entries.delete(key);
    }
  };
  return {
    lookup,
    invalidate(hash: string, appId: string) {
      entries.delete(cacheKey(hash, appId));
    },
  };
}
