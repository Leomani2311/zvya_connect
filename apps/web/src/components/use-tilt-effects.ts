"use client";

import { useEffect } from "react";

/** Cards that tilt toward the pointer. Add `data-tilt` to opt any other element in. */
const TILT_SELECTOR = ".metric-card, .manage-stat, [data-tilt]";
const MAX_DEGREES = 7;

/**
 * One delegated pointer listener for the whole app: the card under the pointer gets CSS variables
 * (--rx/--ry tilt angles, --px/--py pointer offset from the centre in -0.5…0.5, --mx/--my glare
 * position) that globals.css turns into a perspective tilt, a glare and parallax icons.
 * Updates are batched to one per animation frame. Skipped on touch screens and when the user
 * prefers reduced motion.
 */
export function useTiltEffects() {
  useEffect(() => {
    const finePointer = window.matchMedia("(hover: hover) and (pointer: fine)").matches;
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (!finePointer || reducedMotion) return;

    let active: HTMLElement | null = null;
    let lastEvent: PointerEvent | null = null;
    let frame = 0;

    const reset = (element: HTMLElement) => {
      element.classList.remove("is-tilting");
      for (const name of ["--rx", "--ry", "--px", "--py", "--mx", "--my"]) element.style.removeProperty(name);
    };
    const update = () => {
      frame = 0;
      if (!active || !lastEvent) return;
      const rect = active.getBoundingClientRect();
      const x = Math.min(1, Math.max(0, (lastEvent.clientX - rect.left) / rect.width));
      const y = Math.min(1, Math.max(0, (lastEvent.clientY - rect.top) / rect.height));
      active.style.setProperty("--rx", `${((0.5 - y) * MAX_DEGREES).toFixed(2)}deg`);
      active.style.setProperty("--ry", `${((x - 0.5) * MAX_DEGREES).toFixed(2)}deg`);
      active.style.setProperty("--px", (x - 0.5).toFixed(3));
      active.style.setProperty("--py", (y - 0.5).toFixed(3));
      active.style.setProperty("--mx", `${(x * 100).toFixed(1)}%`);
      active.style.setProperty("--my", `${(y * 100).toFixed(1)}%`);
    };
    const onMove = (event: PointerEvent) => {
      const target = event.target instanceof Element ? event.target.closest<HTMLElement>(TILT_SELECTOR) : null;
      if (target !== active) {
        if (active) reset(active);
        active = target;
        active?.classList.add("is-tilting");
      }
      lastEvent = event;
      if (active && !frame) frame = requestAnimationFrame(update);
    };
    const onLeave = () => { if (active) reset(active); active = null; };

    document.addEventListener("pointermove", onMove, { passive: true });
    document.documentElement.addEventListener("pointerleave", onLeave);
    window.addEventListener("blur", onLeave);
    return () => {
      document.removeEventListener("pointermove", onMove);
      document.documentElement.removeEventListener("pointerleave", onLeave);
      window.removeEventListener("blur", onLeave);
      if (frame) cancelAnimationFrame(frame);
      if (active) reset(active);
    };
  }, []);
}
