"use client";

import { useEffect, useRef, useState } from "react";
import { Mic, MicOff } from "lucide-react";

export type MicStatus = "asking" | "ready" | "denied" | "unsupported";

/**
 * Pre-test microphone check. Asks for permission on mount, shows a live level
 * line that moves when the mic hears the student, and releases the mic again
 * on unmount — the real session grabs its own stream when the test starts.
 * The level bar is driven through a ref so it never re-renders at 60fps.
 */
export function MicCheck({ onStatus }: { onStatus?: (s: MicStatus) => void }) {
  const [status, setStatus] = useState<MicStatus>("asking");
  const barRef = useRef<HTMLDivElement | null>(null);
  const onStatusRef = useRef(onStatus);
  onStatusRef.current = onStatus;

  useEffect(() => {
    onStatusRef.current?.(status);
  }, [status]);

  useEffect(() => {
    let cancelled = false;
    let stream: MediaStream | null = null;
    let ctx: AudioContext | null = null;
    let raf = 0;

    (async () => {
      if (!navigator.mediaDevices?.getUserMedia) {
        setStatus("unsupported");
        return;
      }
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        if (cancelled) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        const Ctx = window.AudioContext || (window as any).webkitAudioContext;
        ctx = new Ctx();
        const source = ctx.createMediaStreamSource(stream);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 1024;
        source.connect(analyser);
        const buf = new Uint8Array(analyser.fftSize);
        setStatus("ready");

        const tick = () => {
          analyser.getByteTimeDomainData(buf);
          let sum = 0;
          for (let i = 0; i < buf.length; i++) {
            const d = (buf[i] - 128) / 128;
            sum += d * d;
          }
          const level = Math.min(1, Math.sqrt(sum / buf.length) * 7);
          if (barRef.current) barRef.current.style.transform = `scaleX(${level.toFixed(3)})`;
          raf = requestAnimationFrame(tick);
        };
        tick();
      } catch {
        if (!cancelled) setStatus("denied");
      }
    })();

    return () => {
      cancelled = true;
      cancelAnimationFrame(raf);
      stream?.getTracks().forEach((t) => t.stop());
      ctx?.close().catch(() => {});
    };
  }, []);

  return (
    <div className={`mts-x-miccheck is-${status}`}>
      <div className="mts-x-miccheck-icon" aria-hidden="true">
        {status === "denied" || status === "unsupported" ? <MicOff size={20} /> : <Mic size={20} />}
      </div>
      <div className="mts-x-miccheck-body">
        <div className="mts-x-miccheck-track" role="img" aria-label="Microphone level">
          <div className="mts-x-miccheck-bar" ref={barRef} />
        </div>
        <p className="mts-x-miccheck-note">
          {status === "asking" && "Allow microphone access in your browser to continue."}
          {status === "ready" && "Your microphone is on. The bar moves when it hears you."}
          {status === "denied" &&
            "Microphone is blocked. Allow it from the address bar (lock icon), then reopen this window."}
          {status === "unsupported" && "This browser can't use a microphone. Try Chrome, Edge or Firefox."}
        </p>
      </div>
    </div>
  );
}
