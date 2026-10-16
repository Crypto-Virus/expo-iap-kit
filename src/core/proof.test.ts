import { describe, expect, test } from 'bun:test';
import { purchaseProof, purchaseProofs } from './proof';
import type { RawActiveSubscription, RawPurchase } from './types';
import { androidPlatform, iosPlatform } from '../testing/fakes';

const JWS = 'eyJhbGciOiJFUzI1NiJ9.payload.signature';
const PLAY_TOKEN = 'play-token-abc';

describe('purchaseProof — iOS', () => {
  test('reads the StoreKit JWS from the unified purchaseToken', () => {
    const row: RawPurchase = {
      id: 'tx-1',
      productId: 'pro.monthly',
      transactionId: 'tx-1',
      purchaseToken: JWS,
    };

    expect(purchaseProof(row, iosPlatform)).toEqual({
      platform: 'ios',
      productId: 'pro.monthly',
      transactionId: 'tx-1',
      signedTransaction: JWS,
      // The unified token IS the JWS on iOS; it is not a Play token.
      purchaseToken: null,
    });
  });

  test('prefers jwsRepresentationIOS where a row still carries it', () => {
    const row: RawPurchase = {
      productId: 'pro.monthly',
      transactionId: 'tx-1',
      purchaseToken: 'unified-token',
      jwsRepresentationIOS: JWS,
    };

    expect(purchaseProof(row, iosPlatform)?.signedTransaction).toBe(JWS);
  });

  test('reads an active-subscription row the same way', () => {
    const row: RawActiveSubscription = {
      productId: 'pro.yearly',
      isActive: true,
      transactionId: 'tx-7',
      purchaseToken: JWS,
    };

    expect(purchaseProof(row, iosPlatform)).toEqual({
      platform: 'ios',
      productId: 'pro.yearly',
      transactionId: 'tx-7',
      signedTransaction: JWS,
      purchaseToken: null,
    });
  });
});

describe('purchaseProof — Android', () => {
  test('reads the Play purchase token', () => {
    const row: RawPurchase = {
      productId: 'pro.monthly',
      transactionId: 'GPA.1234',
      purchaseToken: PLAY_TOKEN,
      purchaseState: 'purchased',
    };

    expect(purchaseProof(row, androidPlatform)).toEqual({
      platform: 'android',
      productId: 'pro.monthly',
      transactionId: 'GPA.1234',
      signedTransaction: null,
      purchaseToken: PLAY_TOKEN,
    });
  });

  test('ignores jwsRepresentationIOS', () => {
    const row: RawPurchase = {
      productId: 'pro.monthly',
      jwsRepresentationIOS: JWS,
    };

    expect(purchaseProof(row, androidPlatform)).toBeNull();
  });
});

describe('purchaseProof — nothing to prove', () => {
  /* A bare transaction id is not proof: it is guessable, and a server that
   * moved subscriptions on one would hand them to anyone who asked. */
  test('a row with a transaction id but no token is null', () => {
    const row: RawPurchase = { productId: 'pro.monthly', transactionId: 'tx-1' };

    expect(purchaseProof(row, iosPlatform)).toBeNull();
    expect(purchaseProof(row, androidPlatform)).toBeNull();
  });

  test('empty and null tokens are null', () => {
    expect(
      purchaseProof({ productId: 'p', purchaseToken: '' }, iosPlatform)
    ).toBeNull();
    expect(
      purchaseProof(
        { productId: 'p', purchaseToken: null, jwsRepresentationIOS: null },
        iosPlatform
      )
    ).toBeNull();
    expect(
      purchaseProof({ productId: 'p', purchaseToken: null }, androidPlatform)
    ).toBeNull();
  });

  test('a missing row, or a platform with no store, is null', () => {
    expect(purchaseProof(null, iosPlatform)).toBeNull();
    expect(purchaseProof(undefined, androidPlatform)).toBeNull();
    expect(purchaseProof({ purchaseToken: JWS }, { os: 'other' })).toBeNull();
  });

  test('a missing productId or transactionId is null on the proof, not a reason to drop it', () => {
    expect(purchaseProof({ purchaseToken: JWS }, iosPlatform)).toEqual({
      platform: 'ios',
      productId: null,
      transactionId: null,
      signedTransaction: JWS,
      purchaseToken: null,
    });
  });
});

describe('purchaseProofs', () => {
  test('one proof per token, in first-seen order', () => {
    const active: RawActiveSubscription = {
      productId: 'pro.monthly',
      isActive: true,
      transactionId: 'tx-1',
      purchaseToken: JWS,
    };
    // `getAvailablePurchases` reports the same transaction a second time.
    const available: RawPurchase = {
      id: 'tx-1',
      productId: 'pro.monthly',
      transactionId: 'tx-1',
      purchaseToken: JWS,
    };
    const lifetime: RawPurchase = {
      productId: 'pro.lifetime',
      transactionId: 'tx-2',
      purchaseToken: 'other-jws',
    };

    const proofs = purchaseProofs([active, available, lifetime], iosPlatform);

    expect(proofs.map((p) => p.signedTransaction)).toEqual([JWS, 'other-jws']);
    expect(proofs.map((p) => p.productId)).toEqual([
      'pro.monthly',
      'pro.lifetime',
    ]);
  });

  test('drops rows that carry no token', () => {
    const proofs = purchaseProofs(
      [
        { productId: 'pro.monthly', transactionId: 'tx-1' },
        { productId: 'pro.yearly', purchaseToken: PLAY_TOKEN },
      ],
      androidPlatform
    );

    expect(proofs).toHaveLength(1);
    expect(proofs[0].purchaseToken).toBe(PLAY_TOKEN);
  });

  test('no rows is no proofs', () => {
    expect(purchaseProofs([], iosPlatform)).toEqual([]);
  });
});
