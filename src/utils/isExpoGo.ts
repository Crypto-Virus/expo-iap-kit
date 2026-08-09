import Constants, { ExecutionEnvironment } from 'expo-constants';

/**
 * True inside the Expo Go client, where expo-iap's native module is absent.
 * `appOwnership` is deprecated in expo-constants 17+ but still populated, so it
 * stays as the fallback for older SDKs.
 */
export const isExpoGo: boolean =
  Constants.executionEnvironment === ExecutionEnvironment.StoreClient ||
  Constants.appOwnership === 'expo';
