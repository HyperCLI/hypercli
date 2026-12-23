import { private_, type AcpSessionMessagePage, type KeychainAPI } from '@hypercli.com/sdk';
import { CliError } from './errors.js';
import { pairingCustody } from './private-sessions.js';

/** Recheck access on each snapshot, without creating custody or advancing its pins. */
export async function readHistoryPage(keychain: KeychainAPI, sessionId: string, marked: boolean,
                                      page: AcpSessionMessagePage): Promise<private_.HistoryPage> {
  if (!marked && !page.items.some(row => row.acp && private_.hasPrivateCarriage(row.acp))) return page;
  try {
    const custody = pairingCustody(false);
    const bag = await keychain.getKeybag(sessionId);
    const view = await keychain.auditView({ pairing: true });
    custody.check();
    const { pins } = private_.resolvePairingTrust(view, { local: custody.public, pins: custody.pins });
    return private_.openHistoryPage(page, {
      sessionId, holder: custody.keySet, pins, bag, roster: view.key_sets,
    });
  } catch (error) {
    throw new CliError(`Cannot read private session history: ${error instanceof Error ? error.message : 'access unavailable'}`);
  }
}
