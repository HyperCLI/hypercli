/**
 * Admission tickets for Director's job client sockets.
 *
 * Every socket dial first asks the API for a short-lived ticket and presents it
 * to Director as `Sec-WebSocket-Protocol: job-ticket, <ticket>`; the ticket
 * never goes in a URL. A deployment that issues no ticket yet (the endpoint is
 * missing or answers 503, or the account cannot mint one) is dialed with the
 * legacy `job_key` exactly as before.
 *
 * Browser-safe: nothing here needs Node.
 */
import { APIError } from './errors.js';
import type { HTTPClient } from './http.js';

export type JobTicketPurpose = 'logs' | 'lifecycle' | 'metrics' | 'shell';

/** The WebSocket subprotocol scheme a ticket travels as. */
export const TICKET_PROTOCOL = 'job-ticket';

export interface JobTicket {
  jobId: string;
  ticket: string;
  expiresAt: string | null;
  wsUrl: string | null;
}

export function jobTicketFromDict(data: unknown): JobTicket {
  const source = (data && typeof data === 'object' ? data : {}) as Record<string, unknown>;
  const text = (value: unknown): string => {
    if (typeof value === 'string') return value;
    return value === null || value === undefined ? '' : String(value);
  };
  return {
    jobId: text(source.job_id),
    ticket: text(source.ticket),
    expiresAt: typeof source.expires_at === 'string' ? source.expires_at : null,
    wsUrl: typeof source.ws_url === 'string' ? source.ws_url : null,
  };
}

/** POST /api/jobs/{job_id}/ticket */
export async function requestJobTicket(
  http: HTTPClient,
  jobId: string,
  purpose: JobTicketPurpose,
  shell?: string,
): Promise<JobTicket> {
  const body: { purpose: JobTicketPurpose; shell?: string } = { purpose };
  if (shell !== undefined) body.shell = shell;
  return jobTicketFromDict(await http.post(`/api/jobs/${jobId}/ticket`, body));
}

/** The jobs API a dial belongs to: it mints the ticket and, on fallback, reads the job. */
export interface TicketIssuer {
  ticket(jobId: string, purpose: JobTicketPurpose, shell?: string): Promise<JobTicket>;
  get(jobId: string): Promise<{ jobKey: string }>;
}

export interface SocketTarget {
  url: string;
  /** `["job-ticket", <ticket>]`; empty for the legacy job_key. */
  subprotocols: string[];
  /** The legacy key the URL carries, when it does. */
  jobKey: string;
}

export interface SocketTargetOptions {
  issuer: TicketIssuer;
  /** Director's public base for this client. */
  wsBase: string;
  /** Path (with query) of the ticketed dial. */
  ticketPath: string;
  /** Path of the legacy `job_key` dial, built exactly as before. */
  legacyPath: (jobKey: string) => string;
  shell?: string;
  /** A legacy key the caller already holds; otherwise it is read from the job. */
  jobKey?: string;
}

/**
 * Where to dial one job client socket: by admission ticket when the API issues
 * one, otherwise by the legacy `job_key` exactly as before.
 */
export async function socketTarget(
  jobId: string,
  purpose: JobTicketPurpose,
  options: SocketTargetOptions,
): Promise<SocketTarget> {
  const ticket = await mint(options.issuer, jobId, purpose, options.shell);
  if (ticket) {
    const url = isWebSocketUrl(ticket.wsUrl) ? ticket.wsUrl : `${options.wsBase}${options.ticketPath}`;
    return { url, subprotocols: [TICKET_PROTOCOL, ticket.ticket], jobKey: '' };
  }
  const jobKey = options.jobKey || (await options.issuer.get(jobId)).jobKey;
  return { url: `${options.wsBase}${options.legacyPath(jobKey)}`, subprotocols: [], jobKey };
}

/** Open the socket for a target: protocols only when a ticket is presented, so a legacy dial is unchanged. */
export function openSocket<T>(
  Socket: new (url: string, protocols?: string | string[]) => T,
  target: SocketTarget,
): T {
  return target.subprotocols.length ? new Socket(target.url, target.subprotocols) : new Socket(target.url);
}

/** Director's public base for a client: its HTTP base with a WebSocket scheme and without the /api suffix. */
export function productWsBase(http: HTTPClient): string {
  const base = ((http as any).baseUrl ?? http.base) as string;
  return base.replace('https://', 'wss://').replace('http://', 'ws://').replace(/\/api$/, '');
}

async function mint(
  issuer: TicketIssuer,
  jobId: string,
  purpose: JobTicketPurpose,
  shell?: string,
): Promise<JobTicket | null> {
  try {
    const ticket = await issuer.ticket(jobId, purpose, shell);
    return ticket.ticket ? ticket : null;
  } catch (error) {
    if (error instanceof APIError) {
      // Expected while a deployment does not issue tickets yet, or for an
      // account that cannot mint one: the job_key still admits. Anything
      // else (an unreachable API) is not masked by a legacy attempt.
      return null;
    }
    throw error;
  }
}

function isWebSocketUrl(url: string | null): url is string {
  return !!url && /^wss?:\/\/[^\s/?#]+/i.test(url);
}
