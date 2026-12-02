// lib/speaking-connection.ts
//
// Works out WHY a Speaking Club call did not connect, from the diagnostics the student's browser sends
// (hooks/use-speaking-room-call.ts -> reportConnection). Used by POST /api/speaking-club/connection-report to
// label each report, and shown in the admin Health tab with what to do about it.
//
// How a call connects, so the checks below make sense: (1) the browser joins a Supabase Realtime channel for the
// shift, (2) both students find each other (presence, plus a "hello" broadcast), (3) one sends an offer and the
// other an answer over that channel, (4) the browsers then try to open a direct audio path (or one through the
// TURN relay). Each step can fail differently.

export type ConnectionDetails = {
  signaling?: string;
  signalingHistory?: string[];
  maxPresent?: number;
  helloSent?: number;
  helloReceived?: number;
  msgSent?: number;
  msgFailed?: number;
  iceInfo?: string;
  turnConfigured?: boolean | null;
  peers?: Record<string, { ice?: string; conn?: string; host?: number; srflx?: number; relay?: number; remoteSet?: boolean; queued?: number }>;
  offerResends?: number;
  rebuilds?: number;
  micError?: string | null;
  online?: boolean | null;
  net?: string | null;
};

export type ConnectionCause = { code: string; title: string; fix: string };

export function classifyConnection(outcome: string, timeToConnectMs: number | null, d: ConnectionDetails): ConnectionCause | null {
  if (outcome === "connected") {
    if (timeToConnectMs != null && timeToConnectMs > 30_000) {
      return {
        code: "slow_connect",
        title: "Connected, but it took over 30 seconds",
        fix: "Usually the partner joined late, or a signaling message was lost and the call retried by itself. If many students are slow at the same time, the Realtime plan may be too small for the number of students joining together.",
      };
    }
    return null;
  }

  const history = d.signalingHistory ?? [];
  const everSubscribed = history.some((h) => h.includes("SUBSCRIBED")) || d.signaling === "SUBSCRIBED";
  const peers = Object.values(d.peers ?? {});

  if (d.micError) {
    return d.micError === "NotAllowedError"
      ? {
          code: "mic_blocked",
          title: "The student's browser blocked the microphone",
          fix: "Ask the student to allow the microphone for lingocraft.org (the lock icon in the address bar), then reload the room.",
        }
      : {
          code: "mic_error",
          title: `The microphone could not be opened (${d.micError})`,
          fix: "Another app may be using the microphone, or no microphone is connected. Ask the student to close other apps that use the mic and reload.",
        };
  }
  if (d.online === false) {
    return { code: "offline", title: "The student's device was offline", fix: "Their internet dropped. Nothing to fix on the site; ask them to check their connection and rejoin." };
  }

  // 1. Never got into the Realtime channel.
  if (!everSubscribed) {
    const trouble = history.some((h) => /RETRYING|TIMED_OUT|CHANNEL_ERROR|CLOSED/.test(h));
    return trouble
      ? {
          code: "realtime_unreachable",
          title: "Could not join the Realtime channel (busy, blocked or over its limit)",
          fix: "Supabase Realtime refused or timed out. If it happens to many students at shift start, you are hitting the Realtime limits of the plan (see Supabase > Reports > Realtime: concurrent connections, joins and messages per second). Otherwise the student's network blocks websockets.",
        }
      : {
          code: "realtime_slow",
          title: "The Realtime channel was still joining when the student gave up",
          fix: "Joins are spread over a couple of seconds on purpose; a slow phone network can take longer. Ask the student to rejoin; if it is common, check the Realtime limits in Supabase.",
        };
  }

  // 2. In the channel, but never saw the partner.
  if ((d.maxPresent ?? 0) === 0 && (d.helloReceived ?? 0) === 0) {
    return {
      code: "partner_not_in_room",
      title: "The partner never showed up in the room",
      fix: "This student was in the room, but the partner's browser never joined the same channel. Most often the partner simply did not come, or has their own connection problem (check their report). If both students were definitely in the room, a day or shift mismatch is possible: both must be assigned to the same shift, and rooms only open during that shift's time.",
    };
  }

  // 3. Saw the partner, but the offer/answer never completed.
  if (peers.length === 0 || peers.some((p) => p.remoteSet === false)) {
    return (d.msgFailed ?? 0) > 0
      ? {
          code: "signaling_dropped",
          title: "Realtime refused to deliver some signaling messages",
          fix: "The channel accepted the student but dropped their offer/answer messages: the usual sign of the Realtime messages-per-second limit when many students connect together. Check Supabase > Reports > Realtime, and consider a larger plan.",
        }
      : {
          code: "signaling_lost",
          title: "The partner was found but the offer/answer never got through",
          fix: "The two browsers saw each other but the connection handshake did not complete, even after resends. Ask both students to press Retry connection (or reload). If it is frequent, it is a Realtime delivery problem.",
        };
  }

  // 4. Handshake done, but no audio path could be opened.
  const relayCandidates = peers.reduce((n, p) => n + (p.relay ?? 0), 0);
  if (relayCandidates === 0) {
    return d.turnConfigured === false
      ? {
          code: "no_turn",
          title: "No relay (TURN) server is configured, and the direct path was blocked",
          fix: "Set CLOUDFLARE_TURN_KEY_ID and CLOUDFLARE_TURN_API_TOKEN in the server environment. Without TURN, students behind strict networks (some mobile data, offices) can never connect to each other.",
        }
      : {
          code: "turn_unreachable",
          title: "The TURN relay could not be reached",
          fix: "TURN is configured, but this browser got no relay candidates: the student's network blocks it, or the TURN credentials are invalid/expired. Check CLOUDFLARE_TURN_KEY_ID / CLOUDFLARE_TURN_API_TOKEN, and try the same student on another network.",
        };
  }
  return {
    code: "network_blocked",
    title: "Both sides were ready, but the network blocked the audio path",
    fix: "The handshake worked and the relay was available, but audio still did not flow: a strict firewall or VPN on one side. Ask them to turn off any VPN or try another network (mobile data vs Wi-Fi).",
  };
}
