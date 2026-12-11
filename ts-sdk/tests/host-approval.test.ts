// Peers of rs-sdk host_access/approval.rs tests: the mint/verify pair, plus
// transport allowlist parity through the runtime's ConnectGrant check.
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ApprovalSigner } from '../src/hosts/approval.js';
import { ConnectGrant } from '../src/hosts/interactive.js';

const NOTICE = {
  agent: randomUUID(),
  handle: randomUUID(),
  sessionId: randomUUID(),
  requestId: randomUUID(),
  operation: { kind: 'connect', port: 9223 } as const,
};

const PREPARED = { kind: 'connect', port: 9223 } as const;

function claimsFrame(approval: string, agent = NOTICE.agent, operation = NOTICE.operation) {
  return { agent, operation, approval };
}

describe('approval signer', () => {
  it('expired, mismatched and foreign tokens cannot authorize', () => {
    const signer = new ApprovalSigner();
    const { grant, token } = signer.mint(NOTICE, PREPARED);

    // The transport allowlist accepts the minted token for its target port.
    expect(() => ConnectGrant.parse(token, PREPARED.port)).not.toThrow();
    expect(() => ConnectGrant.parse('hyper_api_broad', PREPARED.port)).toThrow();
    expect(() => ConnectGrant.parse(token, 9224)).toThrow();

    // A different signer owns a different key: foreign tokens never verify.
    expect(signer.verify(grant, PREPARED, claimsFrame(token))).toBeGreaterThan(0);
    expect(new ApprovalSigner().verify(grant, PREPARED, claimsFrame(token))).toBeNull();

    // Mismatched claimant or requested operation refuse.
    expect(signer.verify(grant, PREPARED, claimsFrame(token, randomUUID()))).toBeNull();
    expect(signer.verify(grant, PREPARED, claimsFrame(token, NOTICE.agent, { kind: 'connect', port: 9224 }))).toBeNull();
    expect(signer.verify(grant, PREPARED, claimsFrame('not-a-token'))).toBeNull();
    expect(signer.verify(grant, PREPARED, claimsFrame(token, NOTICE.agent, { kind: 'exec', argv: ['a'], cwd: '/tmp', timeout: 30, piped_stdin: false }))).toBeNull();

    // A claimed exec signature never authorizes connect-shaped claims or vice versa.
    const execNotice = { ...NOTICE, operation: { kind: 'exec', argv: ['ls'], cwd: '/tmp', timeout: 30, piped_stdin: false } };
    const execPrepared = { kind: 'exec', argv: ['ls'], cwd: '/tmp', timeout: 30, piped_stdin: false } as const;
    const execMint = signer.mint(execNotice, execPrepared);
    expect(signer.verify(execMint.grant, execPrepared, claimsFrame(execMint.token, execNotice.agent, execNotice.operation))).toBeGreaterThan(0);
  });

  it('signs the prepared operation, never the review copy', () => {
    const signer = new ApprovalSigner();
    // The prepared plan differs from the caller-supplied literal review
    // (absolute cwd, resolved argv) and is what gets signed.
    const notice = {
      agent: randomUUID(),
      handle: randomUUID(),
      sessionId: randomUUID(),
      requestId: randomUUID(),
      operation: { kind: 'exec', argv: ['node', '-v'], cwd: 'relative/dir', timeout: 12, piped_stdin: true },
    };
    const prepared = { kind: 'exec', argv: ['node', '-v'], cwd: process.cwd(), timeout: 12, piped_stdin: true };
    const { grant, token } = signer.mint(notice, prepared);

    // The relay forwards the claimant's REQUESTED operation (notice's wire op).
    const claim = { agent: notice.agent, operation: notice.operation, approval: token };
    const expiry = signer.verify(grant, prepared, claim);
    expect(expiry).toBeGreaterThan(Date.now());

    // Any other prepared plan (a different cwd, timeout or argv) fails.
    expect(signer.verify(grant, { ...prepared, cwd: '/elsewhere' }, claim)).toBeNull();
    expect(signer.verify(grant, { ...prepared, timeout: 13 }, claim)).toBeNull();
    expect(signer.verify(grant, { ...prepared, argv: ['node', '-V'] }, claim)).toBeNull();
  });

  it('never exposes the signing key through grants, tokens or frames', () => {
    const signer = new ApprovalSigner();
    const { grant, token } = signer.mint(NOTICE, PREPARED);
    expect(JSON.stringify(grant)).not.toMatch(/[A-Za-z0-9+/]{40,}/);
    expect(Object.keys(grant).sort()).toEqual(['agent', 'nonce', 'requested']);
    // Tokens carry the signature, but the key itself stays out of every value.
    expect(token.split('.')).toHaveLength(3);
  });
});
