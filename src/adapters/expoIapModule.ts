import { createExpoIapPort, type ExpoIapModuleLike } from '../core/expoIapPort';
import type { IapPort } from '../core/ports';

/**
 * The ONLY file that names `expo-iap` at runtime.
 *
 * Loaded through a dynamic import so a build with purchases switched off — or an
 * Expo Go session — never reaches the native module. The memo is cleared on
 * rejection: a chunk that failed to load once must stay retryable, otherwise the
 * whole store is dead for the life of the process.
 */
let portPromise: Promise<IapPort> | null = null;

export function loadExpoIapPort(): Promise<IapPort> {
  if (!portPromise) {
    portPromise = import('expo-iap')
      .then((mod) => createExpoIapPort(mod as unknown as ExpoIapModuleLike))
      .catch((error) => {
        portPromise = null;
        throw error;
      });
  }
  return portPromise;
}

/** Test seam: drop the memoised module between cases. */
export function resetExpoIapPort(): void {
  portPromise = null;
}
