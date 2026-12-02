"use client";

import { useEffect, useState } from "react";

// Writes the examiner's question out letter by letter, from the first word to
// the last, once the examiner has finished saying it. The whole question is
// always written in roughly 1.5–3.5 seconds, however long it is.

export function Typewriter({ text }: { text: string }) {
  const [shown, setShown] = useState(0);

  useEffect(() => {
    setShown(0);
    if (!text) return;
    const reduce =
      typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    if (reduce) {
      setShown(text.length);
      return;
    }
    const totalMs = Math.min(3500, Math.max(1500, text.length * 35));
    const tick = 30;
    const perTick = Math.max(1, Math.ceil(text.length / (totalMs / tick)));
    let n = 0;
    const id = setInterval(() => {
      n = Math.min(text.length, n + perTick);
      setShown(n);
      if (n >= text.length) clearInterval(id);
    }, tick);
    return () => clearInterval(id);
  }, [text]);

  return (
    <>
      <span className="sr-only">{text}</span>
      <span aria-hidden="true">{text.slice(0, shown)}</span>
      {shown < text.length && <span className="mts-x-caret" aria-hidden="true" />}
    </>
  );
}
