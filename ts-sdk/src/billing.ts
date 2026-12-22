/**
 * Billing API - balance and transactions
 */
import { getNodeRequire } from '#config-require';
import type { HTTPClient } from './http.js';
import { APIError } from './errors.js';

export interface Balance {
  total: string;
  rewards: string;
  paid: string;
  available: string;
  pendingReservations?: string;
  currency?: string;
  decimals?: number;
  userId?: string;
}

export interface Transaction {
  id: string;
  userId: string;
  amount: number;
  amountUsd: string;
  transactionType: string;
  status: string;
  rewards: boolean;
  jobId: string | null;
  createdAt: string;
  updatedAt: string;
  expiresAt: string | null;
  meta: Record<string, any> | null;
}

export interface ListTransactionsOptions {
  page?: number;
  pageSize?: number;
  transactionType?: string;
  status?: string;
  jobId?: string;
}

export interface TransactionListResponse {
  transactions: Transaction[];
  totalCount: number;
}

export interface TopUpCheckoutSession {
  sessionId: string;
  checkoutUrl: string;
}

export interface TopUpCodeRedemption {
  transactionId: string;
  amountUnits: number;
  amountUsd: string;
  rewards: boolean;
  adjustmentCount: number;
  newBalance: TopUpCodeBalance;
}

export interface TopUpCodeBalance extends Required<Omit<Balance, 'userId'>> {
  paidUnits: number;
  rewardsUnits: number;
  totalUnits: number;
  pendingReservationsUnits: number;
  availableUnits: number;
  premiumPaused: boolean;
}

// Keep the permissive legacy balance mapper out of mutation receipts.
function redemption(data: any, code: string, credential: string): TopUpCodeRedemption {
  const b = data.new_balance;
  // A voucher can be just "4", which occurs in every UUIDv4.
  const safeId = (id: unknown): id is string => typeof id === 'string' && id !== code && !id.includes(credential);
  const tx = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  const money = (usd: unknown, units: number) => {
    if (!Number.isSafeInteger(units)) return false;
    const digits = String(Math.abs(units)).padStart(7, '0');
    return usd === `${units < 0 ? '-' : ''}${digits.slice(0, -6)}.${digits.slice(-6)}`;
  };
  if (!safeId(data.user_id) || !/^[^\s\p{C}]{1,36}$/u.test(data.user_id) ||
      !safeId(data.transaction_id) || !tx.test(data.transaction_id) ||
      typeof data.rewards !== 'boolean' || !Number.isSafeInteger(data.adjustment_count) ||
      data.adjustment_count < 0 || !money(data.amount_usd, data.amount_units) || data.amount_units <= 0 ||
      b.user_id !== data.user_id || b.currency !== 'USD' || b.decimals !== 6 ||
      typeof b.premium_paused !== 'boolean' || !money(b.balance, b.balance_units) ||
      !money(b.rewards_balance, b.rewards_balance_units) || !money(b.total_balance, b.total_balance_units) ||
      !money(b.pending_reservations, b.pending_reservations_units) || b.pending_reservations_units < 0 ||
      !money(b.available_balance, b.available_balance_units) ||
      b.balance_units + b.rewards_balance_units !== b.total_balance_units ||
      b.total_balance_units - b.pending_reservations_units !== b.available_balance_units) {
    throw new Error('Invalid redemption receipt');
  }
  return {
    transactionId: data.transaction_id, amountUnits: data.amount_units,
    amountUsd: data.amount_usd, rewards: data.rewards, adjustmentCount: data.adjustment_count,
    newBalance: {
      currency: b.currency, decimals: b.decimals, premiumPaused: b.premium_paused,
      paid: b.balance, paidUnits: b.balance_units, rewards: b.rewards_balance, rewardsUnits: b.rewards_balance_units,
      total: b.total_balance, totalUnits: b.total_balance_units,
      pendingReservations: b.pending_reservations, pendingReservationsUnits: b.pending_reservations_units,
      available: b.available_balance, availableUnits: b.available_balance_units,
    },
  };
}

function balanceFromDict(data: any): Balance {
  return {
    total: data.total_balance || '0',
    rewards: data.rewards_balance || '0',
    paid: data.balance || '0',
    available: data.available_balance || '0',
    pendingReservations: data.pending_reservations || '0',
    currency: data.currency || 'USD',
    decimals: data.decimals ?? 2,
    userId: data.user_id || '',
  };
}

function transactionFromDict(data: any): Transaction {
  return {
    id: data.id || '',
    userId: data.user_id || '',
    amount: data.amount || 0,
    amountUsd: data.amount_usd || 0,
    transactionType: data.transaction_type || '',
    status: data.status || '',
    rewards: data.rewards || false,
    jobId: data.job_id || null,
    createdAt: data.created_at || '',
    updatedAt: data.updated_at || '',
    expiresAt: data.expires_at || null,
    meta: data.meta || null,
  };
}

export class Billing {
  constructor(private http: HTTPClient) {}

  /**
   * Get account balance
   */
  async balance(): Promise<Balance> {
    const data = await this.http.get('/api/balance');
    return balanceFromDict(data);
  }

  /**
   * Alias for balance() when callers want the richer shape explicitly.
   */
  async balanceDetails(): Promise<Balance> {
    return this.balance();
  }

  /**
   * List transactions
   */
  async transactions(limit: number = 50, page: number = 1): Promise<Transaction[]> {
    const data = await this.listTransactions({ page, pageSize: limit });
    return data.transactions;
  }

  /**
   * List transactions with filters and pagination metadata.
   */
  async listTransactions(options: ListTransactionsOptions = {}): Promise<TransactionListResponse> {
    const params: Record<string, string> = {
      page: String(options.page ?? 1),
      page_size: String(options.pageSize ?? 50),
    };
    if (options.transactionType) params.transaction_type = options.transactionType;
    if (options.status) params.status = options.status;
    if (options.jobId) params.job_id = options.jobId;

    const data = await this.http.get('/api/tx', params);
    const txList = data.transactions || [];
    return {
      transactions: txList.map(transactionFromDict),
      totalCount: data.total_count || txList.length,
    };
  }

  /**
   * Get a specific transaction
   */
  async getTransaction(transactionId: string): Promise<Transaction> {
    const data = await this.http.get(`/api/tx/${transactionId}`);
    return transactionFromDict(data);
  }

  /**
   * Create a Stripe Checkout session for balance top-ups.
   */
  async createTopUpCheckout(amount: number): Promise<TopUpCheckoutSession> {
    const data = await this.http.post('/api/stripe/top_up', { amount });
    return {
      sessionId: data.session_id || '',
      checkoutUrl: data.checkout_url || '',
    };
  }

  /**
   * Node.js only. Browser fetch cannot reliably suppress HTTP 421 replay.
   */
  async redeemTopUpCode(code: string): Promise<TopUpCodeRedemption> {
    if (!getNodeRequire()) throw new Error('Top-up redemption requires Node.js; request not sent');
    if (typeof code !== 'string' || !code.trim()) throw new TypeError('Top-up code required');
    code = code.trim();
    const credential = this.http.credential;
    if (!credential || !/^[!-~]+$/.test(credential)) {
      throw new TypeError('Valid API key required for top-up redemption');
    }
    let base: URL;
    try {
      base = new URL(this.http.base);
    } catch {
      throw new TypeError('Invalid product API base; top-up request not sent');
    }
    if (!base || !['https:', 'http:'].includes(base.protocol) || base.username || base.password ||
        /[?#\\\s]/.test(this.http.base)) {
      throw new TypeError('Invalid product API base; top-up request not sent');
    }
    const unknown = 'Top-up outcome unknown; check balance and transactions before retrying';
    try {
      const data = await this.http.post('/api/topup-codes/redeem', { code }, {
        singleTransmission: true, trace: false,
      });
      return redemption(data, code, credential);
    } catch (error) {
      if (error instanceof APIError) {
        const detail = error.statusCode >= 500 ? unknown : 'Top-up redemption rejected';
        throw new APIError(error.statusCode, detail, 'POST');
      }
      throw new Error(unknown);
    }
  }
}
