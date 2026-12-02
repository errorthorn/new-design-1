"use client";

import { useEffect, useRef } from "react";

// The candidate's recording waveform: a smooth scrolling line (like the real
// test-centre screen) instead of bars. It is driven by the real voice flag
// from the mic-volume detector — flat-ish when the candidate is quiet, big
// swings while they speak.

type Props = { active: boolean; height?: number };

const POINTS = 90; // samples across the width
const STEP_MS = 55; // how often a new sample scrolls in

export function LiveWave({ active, height = 56 }: Props) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const activeRef = useRef(active);
  activeRef.current = active;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const reduceMotion =
      typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

    const samples: number[] = Array.from({ length: POINTS }, () => 0.04);
    let level = 0.04;
    let lastStep = 0;
    let raf = 0;
    let sign = 1;

    const resize = () => {
      const dpr = window.devicePixelRatio || 1;
      const { width, height: h } = canvas.getBoundingClientRect();
      canvas.width = Math.max(1, Math.round(width * dpr));
      canvas.height = Math.max(1, Math.round(h * dpr));
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    resize();
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(resize) : null;
    ro?.observe(canvas);

    const draw = (now: number) => {
      if (now - lastStep >= STEP_MS) {
        lastStep = now;
        const target = activeRef.current ? 0.3 + Math.random() * 0.7 : 0.03 + Math.random() * 0.04;
        level += (target - level) * 0.55;
        samples.shift();
        samples.push(level);
      }

      const w = canvas.clientWidth;
      const h = canvas.clientHeight;
      ctx.clearRect(0, 0, w, h);
      ctx.lineWidth = 1.6;
      ctx.lineJoin = "round";
      ctx.lineCap = "round";
      ctx.strokeStyle = getComputedStyle(canvas).color || "#111";

      const mid = h / 2;
      const amp = h * 0.46;
      const dx = w / (POINTS - 1);
      sign = 1;
      ctx.beginPath();
      ctx.moveTo(0, mid);
      for (let i = 1; i < POINTS; i++) {
        sign = -sign;
        const x = i * dx;
        const y = mid + sign * samples[i] * amp;
        const px = (i - 1) * dx;
        const py = mid - sign * samples[i - 1] * amp;
        ctx.quadraticCurveTo(px, py, (x + px) / 2, (y + py) / 2);
      }
      ctx.stroke();

      if (!reduceMotion) raf = requestAnimationFrame(draw);
    };
    raf = requestAnimationFrame(draw);

    return () => {
      cancelAnimationFrame(raf);
      ro?.disconnect();
    };
  }, []);

  return <canvas ref={canvasRef} className="mts-x-linewave" style={{ height }} aria-hidden="true" />;
}
