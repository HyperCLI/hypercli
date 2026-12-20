import { describe, it, expect } from 'vitest';
import { Billing } from '../src/billing.js';

describe('Billing.redeemTopUpCode', () => {
  it('posts the snake_case code body to the user redeem route and maps the camelCase response', async () => {
    const calls: Array<[string, unknown]> = [];
    const http = {
      post: async (path: string, body?: unknown) => {
        calls.push([path, body]);
        return {
          user_id: 'user-1',
          transaction_id: 'tx-1',
          amount_units: 1_234_567,
          amount_usd: '1.234567',
          rewards: true,
          adjustment_count: 2,
          new_balance: {
            user_id: 'user-1',
            balance: '2.000000',
            rewards_balance: '1.234567',
            total_balance: '3.234567',
            pending_reservations: '0.000000',
            available_balance: '3.234567',
          },
        };
      },
    };

    const result = await new Billing(http as never).redeemTopUpCode('ABC-123');

    expect(calls).toEqual([['/api/topup-codes/redeem', { code: 'ABC-123' }]]);
    expect(result.transactionId).toBe('tx-1');
    expect(result.userId).toBe('user-1');
    expect(result.amountUnits).toBe(1_234_567);
    expect(result.amountUsd).toBe('1.234567');
    expect(result.rewards).toBe(true);
    expect(result.adjustmentCount).toBe(2);
    expect(result.newBalance.total).toBe('3.234567');
    expect(result.newBalance.rewards).toBe('1.234567');
    expect(result.newBalance.paid).toBe('2.000000');
    expect(result.newBalance.available).toBe('3.234567');
  });

  it('tolerates a backend response without a new_balance object', async () => {
    const http = {
      post: async () => ({
        transaction_id: 'tx-2',
        amount_units: 5,
        amount_usd: '0.000005',
        rewards: false,
        adjustment_count: 0,
      }),
    };

    const result = await new Billing(http as never).redeemTopUpCode('X');

    expect(result.transactionId).toBe('tx-2');
    expect(result.newBalance.total).toBe('0');
  });
});
