"use client";

// lib/webrtc/signaling-channel.ts
//
// Phase 2 (plan §3.1): peer discovery + SDP/ICE exchange over a single
// Supabase Realtime channel per room_code. No new signaling server —
// Supabase Realtime is already in the stack (used elsewhere for auth-free
// browser access via the anon key, see lib/supabase-browser.ts).
//
// One channel per room_code (e.g. "speaking-room-room-07") — only the
// active users in that room's current shift ever join it, so SDP/ICE
// traffic never crosses between rooms (plan §3.1, §3.6).
//
// This file only knows about "peers in this room" and "messages between
// them" — it has no opinion on RTCPeerConnection at all. That logic lives
// in use-speaking-room-call.ts, which is what makes this piece testable/
// reusable on its own.

import { supabaseBrowser } from "@/lib/supabase-browser";
import type { RealtimeChannel } from "@supabase/supabase-js";

export type SignalMessage =
  | { type: "offer"; from: string; to: string; sdp: RTCSessionDescriptionInit }
  | { type: "answer"; from: string; to: string; sdp: RTCSessionDescriptionInit }
  | { type: "ice-candidate"; from: string; to: string; candidate: RTCIceCandidateInit }
  // "I'm here": sent (to "*" = everyone in the room, or to one peer) every few seconds until a call is
  // connected. It does not depend on Supabase presence, which is rate limited on the free plan and was the
  // only way two students ever found each other.
  | { type: "hello"; from: string; to: string; name: string };

export type PresenceInfo = { peerId: string; name: string };

export type RoomSignaling = {
  /** Send a signaling message to one specific peer in the room (or to "*" for everyone). Resolves true if the server accepted it. */
  send: (msg: SignalMessage) => Promise<boolean>;
  /** Counters + channel status history, for connection reports. */
  getStats: () => { sent: number; failed: number; history: string[] };
  /** Subscribe to signaling messages addressed to `selfId`. Returns an unsubscribe fn. */
  onMessage: (handler: (msg: SignalMessage) => void) => () => void;
  /** Subscribe to presence changes (who's currently in the room). */
  onPresence: (handler: (peers: PresenceInfo[]) => void) => () => void;
  /** Subscribe to the Realtime channel's own status (SUBSCRIBED / CHANNEL_ERROR / TIMED_OUT / CLOSED). */
  onStatus: (handler: (status: string) => void) => () => void;
  /** Leave the channel and stop all realtime traffic for this room. */
  leave: () => Promise<void>;
};

/**
 * Joins the Supabase Realtime channel for `roomCode` as `selfId` (a stable
 * per-session id — the room page uses the signed-in user's email) and
 * returns a small pub/sub interface over it.
 */
export function joinRoomSignaling(
  roomCode: string,
  selfId: string,
  selfName: string,
  /** Unguessable per-room token from /api/speaking-club/room-access; falls back to roomCode (dev ?as= path only). */
  channelKey?: string
): RoomSignaling {
  const topic = `speaking-room-${channelKey ?? roomCode}`;
  let channel: RealtimeChannel | null = null;

  const messageHandlers = new Set<(msg: SignalMessage) => void>();
  const presenceHandlers = new Set<(peers: PresenceInfo[]) => void>();
  const statusHandlers = new Set<(status: string) => void>();
  let lastStatus = "JOINING";
  const t0 = Date.now();
  const history: string[] = [];
  let sentCount = 0;
  let failedCount = 0;
  let everSubscribed = false;
  let left = false;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let attempt = 0;

  // Free-tier Supabase Realtime allows ~100 channel joins/second. When a whole shift (50 rooms)
  // opens its room in the same second, a small random delay spreads the joins out, and a failed
  // first join is retried with a growing delay instead of leaving the student stuck on "Connecting".
  const JOIN_JITTER_MS = 2000;
  const MAX_JOIN_ATTEMPTS = 6;

  function currentPresence(): PresenceInfo[] {
    const state = channel?.presenceState<{ name: string }>() ?? {};
    return Object.entries(state).map(([peerId, entries]) => ({
      peerId,
      name: entries[0]?.name ?? peerId,
    }));
  }

  function setStatus(status: string) {
    if (history[history.length - 1]?.split(" ")[1] !== status && history.length < 30) {
      history.push(`${Math.round((Date.now() - t0) / 1000)}s ${status}`);
    }
    lastStatus = status;
    statusHandlers.forEach((h) => h(status));
  }

  function open() {
    if (left) return;
    const ch: RealtimeChannel = supabaseBrowser.channel(topic, {
      config: {
        broadcast: { self: false },
        presence: { key: selfId },
      },
    });
    channel = ch;

    ch.on("broadcast", { event: "signal" }, (payload) => {
      const msg = payload.payload as SignalMessage;
      // Broadcast reaches everyone in the room; only react to messages
      // addressed to us (mesh signaling between up to 3 peers, plan §3.2) or to everyone ("*").
      if (msg.to !== selfId && msg.to !== "*") return;
      messageHandlers.forEach((h) => h(msg));
    }).on("presence", { event: "sync" }, () => {
      const peers = currentPresence();
      presenceHandlers.forEach((h) => h(peers));
    });

    let tracked = false;
    ch.subscribe(async (status) => {
      if (left || channel !== ch) return;
      if (status === "SUBSCRIBED") {
        everSubscribed = true;
        setStatus(status);
        if (!tracked) {
          tracked = true;
          await ch.track({ name: selfName });
        }
        return;
      }
      // The initial join failed (busy server / rate limit). Retry with backoff + jitter.
      // After it has connected once, supabase-js rejoins by itself, so only the first join is handled here.
      if ((status === "TIMED_OUT" || status === "CHANNEL_ERROR") && !everSubscribed && attempt < MAX_JOIN_ATTEMPTS) {
        attempt += 1;
        const delay = Math.min(15000, 1000 * 2 ** (attempt - 1)) + Math.random() * 1000;
        // Tell the UI so it can show a friendly "room is busy, trying again" line instead of a frozen spinner.
        setStatus("RETRYING");
        if (retryTimer) clearTimeout(retryTimer);
        retryTimer = setTimeout(() => {
          retryTimer = null;
          void supabaseBrowser.removeChannel(ch).finally(open);
        }, delay);
        return; // the error is not shown as a failure yet; the retry may fix it
      }
      setStatus(status);
    });
  }

  retryTimer = setTimeout(() => {
    retryTimer = null;
    open();
  }, Math.random() * JOIN_JITTER_MS);

  return {
    async send(msg) {
      // A dropped offer/answer/ICE message can leave a call half-connected, so retry a few times.
      for (let i = 0; i < 4; i++) {
        if (left || !channel) return false;
        try {
          const res = await channel.send({ type: "broadcast", event: "signal", payload: msg });
          if (res === "ok") {
            sentCount += 1;
            return true;
          }
        } catch {
          /* fall through to retry */
        }
        await new Promise((r) => setTimeout(r, 250 * (i + 1) + Math.random() * 250));
      }
      failedCount += 1;
      return false;
    },
    getStats() {
      return { sent: sentCount, failed: failedCount, history: history.slice() };
    },
    onMessage(handler) {
      messageHandlers.add(handler);
      return () => messageHandlers.delete(handler);
    },
    onPresence(handler) {
      presenceHandlers.add(handler);
      return () => presenceHandlers.delete(handler);
    },
    onStatus(handler) {
      statusHandlers.add(handler);
      handler(lastStatus);
      return () => statusHandlers.delete(handler);
    },
    async leave() {
      left = true;
      if (retryTimer) clearTimeout(retryTimer);
      statusHandlers.clear();
      messageHandlers.clear();
      presenceHandlers.clear();
      if (channel) {
        await channel.untrack().catch(() => {});
        await supabaseBrowser.removeChannel(channel);
      }
    },
  };
}
