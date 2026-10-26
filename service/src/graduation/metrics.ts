import type { GraduationPath } from '../db/graduations';

/** In-process counters of the accounts this process created, per path (reported by /health). */
export class GraduationMetrics {
  private readonly created: Record<GraduationPath, number> = { claimed: 0, paid: 0 };

  count(path: GraduationPath): void {
    this.created[path] += 1;
  }

  snapshot(): Record<GraduationPath, number> {
    return { ...this.created };
  }
}
