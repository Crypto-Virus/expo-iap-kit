import { ReactNode } from 'react';
import { IAPContext } from './IAPContext';
import { useIAPSetup, type UseIAPSetupConfig } from '../hooks/useIAPSetup';

export interface IAPKitProviderProps extends UseIAPSetupConfig {
  children: ReactNode;
}

export function IAPKitProvider({ children, ...config }: IAPKitProviderProps) {
  const { connected, restorePurchases, requestPurchase, finishTransaction } =
    useIAPSetup(config);

  return (
    <IAPContext.Provider
      value={{ connected, restorePurchases, requestPurchase, finishTransaction }}
    >
      {children}
    </IAPContext.Provider>
  );
}
