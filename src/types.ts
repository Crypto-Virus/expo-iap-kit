import type { ProductSubscription, Purchase } from 'expo-iap';
import type { UseIAPSetupConfig } from './hooks/useIAPSetup';

/** The provider/hook configuration. Kept as a named alias for consumers that
 *  type their own wrapper components. */
export type IAPKitConfig = UseIAPSetupConfig;

export interface IAPContextValue {
  connected: boolean;
  restorePurchases: () => Promise<void>;
  requestPurchase: ((options: any) => Promise<any>) | null;
  finishTransaction: (purchase: Purchase) => Promise<void>;
}

export type { ProductSubscription, Purchase } from 'expo-iap';
