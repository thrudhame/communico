import type { FacadeObservations } from '#tests/helpers/facade-process.ts';

export async function waitForRetainedRoomApplication(
  observations: FacadeObservations,
  facade: string,
  room: string,
  localEvent: string,
  signal: AbortSignal,
): Promise<void> {
  const stream = 'room:' + room;
  const operation = `restore-log:${stream}:${localEvent}`;
  await observations.wait(
    function localReplayApplied(event) {
      return event.kind === 'applied' && event.peer === facade &&
        event.record.source === facade && event.record.stream === stream &&
        event.record.operationId === operation;
    },
    0,
    function roomReplayFailure(scope) {
      return scope.peer === facade && scope.source === facade &&
        scope.stream === stream;
    },
    signal,
  );
}

/** Wait for the receiver's durable lane release, not merely for pairing or
 * room replay. A cut can already be clear or need a later settlement. */
export async function waitForDestinationCustody(
  observations: FacadeObservations,
  pairing: string,
  retired: string,
  destination: string,
  signal: AbortSignal,
): Promise<void> {
  function ownerControl(scope: {
    source: string;
    incarnation: string;
    stream: string;
  }) {
    return scope.source === 'home' && scope.incarnation === pairing &&
      scope.stream === 'owner-control';
  }
  await observations.wait(
    function laneReleased(event) {
      if (
        event.kind !== 'applied' || event.peer !== 'home' ||
        !ownerControl(event.record)
      ) return false;
      const control = event.record.payload as {
        kind?: string;
        retired?: string;
        destination?: string;
        destinations?: string[];
      } | null;
      return control?.retired === retired &&
        (control.kind === 'custody-settled'
          ? control.destination === destination
          : control.kind === 'custody-cut' &&
            Array.isArray(control.destinations) &&
            !control.destinations.includes(destination));
    },
    0,
    (scope) => scope.peer === 'home' && ownerControl(scope),
    signal,
  );
}
