// Published, disposable test material. These keys must never be enrolled anywhere.
import { createHash, createPrivateKey, createPublicKey } from 'node:crypto';

const roles = Object.freeze({
  enrollment: 'policy-approver',
  activation: 'policy-approver',
  'nonce-issuance': 'authority',
  'report-submission': 'producer',
  revocation: 'policy-approver',
  'witness-proposal': 'witness',
  'registrar-certification': 'registrar',
});

const transitionRoles = Object.freeze({
  'witness-proposal': 'authority',
  'witness-attestation': 'witness',
  'registrar-certificate': 'registrar',
  'authority-publication-receipt': 'authority',
  'consumer-freshness-challenge': 'consumer',
  'registrar-freshness-response': 'registrar',
});

const TEST_SEED_PREFIX = 'ResolveIQ disposable synthetic fixture seed v1:';
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

/** Derive distinct public test identities and one disposable signing key per purpose. */
function makeIdentities(purposes, seedLabel) {
  const signers = Object.create(null);
  const trust = Object.create(null);
  for (const [purpose, role] of Object.entries(purposes)) {
    const keyId = 'synthetic-' + purpose;
    const seed = createHash('sha256').update(TEST_SEED_PREFIX + seedLabel + purpose, 'ascii').digest();
    const privateKey = createPrivateKey({
      key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]), format: 'der', type: 'pkcs8',
    });
    const identity = { purpose, role, keyId };
    signers[purpose] = Object.freeze({ ...identity, privateKey });
    trust[purpose] = Object.freeze({ ...identity, publicKey: createPublicKey(privateKey) });
  }
  return Object.freeze({ signers: Object.freeze(signers), trust: Object.freeze(trust) });
}

// Retain the Milestone 1 fixture bytes and use a separate key per new purpose.
export function createSyntheticIdentities() {
  return makeIdentities(roles, '');
}

export function createSyntheticTransitionIdentities() {
  return makeIdentities(transitionRoles, 'milestone-2:');
}
