import type { BoardState } from "../board/types.js";
import type { JobStore } from "../jobs/store.js";
import type { VigilConfig } from "../lib/config.js";
import { renderPanel } from "./panel.js";

/** Braille spinner frames (identical to pi-tui's loader default). */
export const SPIN_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;
/** Retry marker: eight directional arrows rotate in one direction. */
export const RETRY_FRAMES = ["↑", "↗", "→", "↘", "↓", "↙", "←", "↖"] as const;
/** Elapsed marker: six-step starburst pulse. */
export const STAR_FRAMES = ["✧", "✶", "✷", "✸", "✹", "✺"] as const;

export interface FrameIcons {
  spin: string;
  retry: string;
  star: string;
}

/** Each icon family cycles on its own length, all driven by the same frame index. */
export function framesFor(frameIndex: number): FrameIcons {
  return {
    spin: SPIN_FRAMES[frameIndex % SPIN_FRAMES.length],
    retry: RETRY_FRAMES[frameIndex % RETRY_FRAMES.length],
    star: STAR_FRAMES[frameIndex % STAR_FRAMES.length],
  };
}

export interface BreathingHost {
  requestRender(): void;
}

export interface BreathingComponent {
  render(width: number): string[];
  invalidate(): void;
  dispose(): void;
}

export function anyRunning(jobs: JobStore): boolean {
  return jobs.all().some((j) => j.status === "running");
}

/** Swap the three running-row icons in one pass; every other row stays byte-identical. */
export function applyFrame(rows: string[], icons: FrameIcons, active = true): string[] {
  if (!active) return rows;
  return rows.map((row) => {
    let out = row;
    if (out.includes("◐")) out = out.replace("◐", icons.spin);
    if (out.includes("↻")) out = out.replace("↻", icons.retry);
    if (out.includes("✶")) out = out.replace("✶", icons.star);
    return out;
  });
}

/**
 * Spinner widget (§27): the component instance is stable (registered once via a widget factory),
 * renders the live panel on demand, and owns a single interval that exists only while a job runs.
 */
export function createBreathingWidget(input: {
  board(): BoardState;
  jobs: JobStore;
  cfg(): VigilConfig;
}) {
  let host: BreathingHost | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let frame = 0;

  const spinning = (): boolean => input.cfg().breathingLight === "spin" && anyRunning(input.jobs);

  const stop = (): void => {
    if (timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
  };

  const sync = (): boolean => {
    const ms = Math.max(100, input.cfg().breathingMs);
    if (spinning()) {
      if (timer === undefined) {
        timer = setInterval(() => {
          frame = (frame + 1) % SPIN_FRAMES.length;
          host?.requestRender();
        }, ms);
      }
      return false;
    }
    if (timer !== undefined) {
      // Leaving the running state: stop the spinner and repaint once so the stopped frame shows
      // the final state (done/queued) immediately instead of waiting for an external stamp change.
      stop();
      host?.requestRender();
      return true;
    }
    return false;
  };

  const component: BreathingComponent = {
    render(width: number): string[] {
      const active = spinning();
      if (!active) stop();
      return applyFrame(renderPanel(input.board(), input.jobs, input.cfg(), width), framesFor(frame), active);
    },
    invalidate(): void {
      if (sync()) return;                                  // the stop transition already repainted
      host?.requestRender();
    },
    dispose(): void {
      stop();
    },
  };

  return {
    /** Widget factory handed to `ctx.ui.setWidget` — pi keeps this component instead of rebuilding. */
    factory: (tui: BreathingHost): BreathingComponent => {
      host = tui;
      sync();
      return component;
    },
    component,
    invalidate: (): void => component.invalidate(),
    dispose: (): void => component.dispose(),
    frame: (): number => frame,
    active: spinning,
  };
}
