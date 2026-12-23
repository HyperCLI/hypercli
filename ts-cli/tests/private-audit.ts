import { private_ as p } from '@hypercli.com/sdk';

export const account = '11111111-1111-4111-8111-111111111111';
const uid = 'bbbbbbbb-1111-4111-8111-111111111111';

export function approval(signer: p.KeySetPrivate, applicant: p.KeySetPublic,
                         pairing_id = 'aaaaaaaa-bbbb-8088-8ddd-eeeeeeeeeeee', sas_digits = '83DCH5N9') {
  const message = p.admissionMessage(p.hexToBytes(pairing_id.replaceAll('-', '')), sas_digits,
    p.b64decode(applicant.sig_pk), p.b64decode(applicant.wrap_pk));
  return { pairing_id, sas_digits, admitter_sig_kid: p.keySetPublic(signer).sig_kid,
    applicant_sig_kid: applicant.sig_kid, applicant_wrap_kid: applicant.wrap_kid,
    applicant_sig_pk: applicant.sig_pk, applicant_wrap_pk: applicant.wrap_pk,
    admission_sig: p.b64encode(p.sign(signer.sig_sk, message)), consumed_at: '2026-01-02T00:00:00Z' };
}

export function audit(rows: object[], pairing_admissions: ReturnType<typeof approval>[] = []) {
  return { account, generations: [{ uid, generation: 1, invalidated_at: null }], pairing_admissions,
    key_sets: rows.map((row, i) => ({ generation_uid: uid, kind: 'cli', runner_id: null, p0: false,
      key_set_id: `22222222-1111-4111-8111-11111111111${i}`, revoked_at: null, ...row })) };
}
