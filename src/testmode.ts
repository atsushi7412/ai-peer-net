import { StateError } from './errors.ts';

export const isTestMode = (): boolean => false;
export function assertTestMode(what: string): void {
  throw new StateError('X_TEST_ONLY', what);
}
