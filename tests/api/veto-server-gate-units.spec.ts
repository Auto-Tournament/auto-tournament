import { test, expect } from '@playwright/test';
import { splitByCapacity } from '../../api/src/integrations/cs2/veto/serverGate';
import {
  setWaitingForServer,
  vetoWaitsForServer,
} from '../../api/src/integrations/cs2/veto/serverGateState';

/**
 * A veto waits for a free server (Vikunja #444): with more matches ready than
 * servers, only as many vetoes open as there are servers no match has claimed,
 * in queue order; the rest wait.
 *
 * @tag api
 * @tag veto
 */

test.describe('veto server gate', { tag: ['@api'] }, () => {
  test('opens as many vetoes as there are unclaimed servers, in queue order', () => {
    const queue = ['r1m1', 'r1m2', 'r1m3', 'r1m4'];
    expect(splitByCapacity(queue, 2, 0)).toEqual({
      open: ['r1m1', 'r1m2'],
      wait: ['r1m3', 'r1m4'],
    });
    // One server already taken by a veto under way: one more opens.
    expect(splitByCapacity(queue, 2, 1)).toEqual({
      open: ['r1m1'],
      wait: ['r1m2', 'r1m3', 'r1m4'],
    });
  });

  test('no free server: every veto waits; plenty: every veto opens', () => {
    const queue = ['a', 'b'];
    expect(splitByCapacity(queue, 0, 0)).toEqual({ open: [], wait: ['a', 'b'] });
    // More claimed than servers (a server went offline) is not a negative count.
    expect(splitByCapacity(queue, 1, 3)).toEqual({ open: [], wait: ['a', 'b'] });
    expect(splitByCapacity(queue, 8, 2)).toEqual({ open: ['a', 'b'], wait: [] });
  });

  test('the waiting set answers per match', () => {
    setWaitingForServer(['r2m1']);
    expect(vetoWaitsForServer('r2m1')).toBe(true);
    expect(vetoWaitsForServer('r2m2')).toBe(false);
    setWaitingForServer([]);
    expect(vetoWaitsForServer('r2m1')).toBe(false);
  });
});
