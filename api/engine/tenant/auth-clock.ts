import { StoragePressureError } from '#engine/store/pressure.ts';

export type AuthClockAttempt = {
  readonly persist: boolean;
  required?: boolean;
  settled?: (persisted: boolean) => void;
};

/** The facade owns observations that could not be committed in this process. */
export class AccountAuthClock {
  private readonly floors = new Map<string, number>();
  private underPressure = false;

  floor(localpart: string): number {
    return this.floors.get(localpart) ?? 0;
  }

  settled(localpart: string, now: number, persisted: boolean): void {
    if (persisted) {
      this.underPressure = false;
      return;
    }
    this.floors.set(localpart, Math.max(now, this.floor(localpart)));
    if (this.underPressure) return;
    this.underPressure = true;
    console.warn(
      'facade auth: deferring clock persistence under storage pressure',
    );
  }
}

/** A refused statement poisons its whole transaction. Retry with fresh auth
 * checks and only the clock persistence disabled, never in the same Conn. */
export async function withAccountAuthClock<T>(
  lookup: (clock: AuthClockAttempt) => Promise<T>,
): Promise<T> {
  const clock: AuthClockAttempt = { persist: true };
  let result: T;
  try {
    result = await lookup(clock);
  } catch (error) {
    if (
      !(error instanceof StoragePressureError) || !clock.settled ||
      clock.required
    ) throw error;
    clock.settled(false);
    const deferred: AuthClockAttempt = { persist: false };
    result = await lookup(deferred);
    deferred.settled?.(false);
    return result;
  }
  clock.settled?.(true);
  return result;
}
