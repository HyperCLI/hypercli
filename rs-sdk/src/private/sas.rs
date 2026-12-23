// SPDX-License-Identifier: Apache-2.0
// Adapted for the HyperCLI Rust SDK.
//! Committed ephemeral key exchange and short authentication strings.

use crate::private::{Error, Result};
use rand_core::RngCore;
use sha2::Digest;
use x25519_dalek::{PublicKey as XPublicKey, StaticSecret as XStaticSecret};

/// The SAS domain label (v2: the format change is a hard cutover — no
/// old-stack ceremony can half-match a new-stack one).
pub const SAS_LABEL: &[u8] = b"hypercli/sas/v2";
/// The pairing-admission signature's domain label.
pub const ADMISSION_LABEL: &[u8] = b"hypercli/pairing/v1";
/// The 32-character unambiguous SAS alphabet: 0-9 and A-Z minus I, L,
/// O, U (Crockford-style) — no glyph a human reads aloud ambiguously.
pub const SAS_ALPHABET: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/// The commitment over one side's ephemeral public key (reveal comes
/// after both commitments are on the table).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Commitment(pub [u8; 32]);

/// One side of a pairing exchange.
pub struct PairingSide {
    secret: XStaticSecret,
    /// The ephemeral public key, revealed only after both commitments.
    pub public: XPublicKey,
    commitment: Commitment,
}

impl std::fmt::Debug for PairingSide {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // The scalar never prints (the KeySetPrivate precedent).
        formatter
            .debug_struct("PairingSide")
            .field("public", &self.public)
            .field("commitment", &self.commitment)
            .finish_non_exhaustive()
    }
}

impl PairingSide {
    /// Start a side with OS-randomness (or an injected seed for
    /// fixtures).
    pub fn new(seed: Option<[u8; 32]>) -> Self {
        let material = match seed {
            Some(seed) => seed,
            None => {
                let mut material = [0u8; 32];
                rand_core::OsRng.fill_bytes(&mut material);
                material
            }
        };
        let secret = XStaticSecret::from(material);
        let public = XPublicKey::from(&secret);
        let mut preimage = Vec::with_capacity(SAS_LABEL.len() + 32);
        preimage.extend_from_slice(SAS_LABEL);
        preimage.extend_from_slice(b"commit");
        preimage.extend_from_slice(public.as_bytes());
        let commitment = Commitment(sha2::Sha256::digest(&preimage).into());
        Self {
            secret,
            public,
            commitment,
        }
    }

    /// The commitment to publish first.
    pub fn commitment(&self) -> Commitment {
        self.commitment.clone()
    }

    /// Verify the peer's revealed key against its commitment. Called only
    /// after both commitments were fixed — commit-then-reveal.
    pub fn verify_peer(&self, peer: &XPublicKey, peer_commitment: &Commitment) -> Result<()> {
        let mut preimage = Vec::with_capacity(SAS_LABEL.len() + 32);
        preimage.extend_from_slice(SAS_LABEL);
        preimage.extend_from_slice(b"commit");
        preimage.extend_from_slice(peer.as_bytes());
        if sha2::Sha256::digest(&preimage)[..] == peer_commitment.0[..] {
            Ok(())
        } else {
            Err(Error::Crypto)
        }
    }

    /// Compute the shared `Z` with the peer's revealed ephemeral —
    /// aborting on the all-zero output (N2: the small-order forcing
    /// defense; a MITM's low-order ephemeral must abort the pairing, not
    /// compute a known code).
    pub fn shared(&self, peer: &XPublicKey) -> Result<[u8; 32]> {
        let shared = self.secret.diffie_hellman(peer);
        if shared.was_contributory() {
            Ok(*shared.as_bytes())
        } else {
            Err(Error::Crypto)
        }
    }
}

/// The 8-character SAS code, displayed 4-and-4 with a hyphen
/// (ABCD-1234). The admitter's and applicant's revealed ephemerals both
/// feed the hash, so neither side can steer the code; the key set
/// deliberately does not (the code compares the
/// channel, never the enrollee). Five raw bytes of the digest — 40
/// bits — base-32 encode over the unambiguous alphabet.
pub fn sas_code(
    pairing_id: &[u8],
    admitter_eph: &XPublicKey,
    applicant_eph: &XPublicKey,
    z: &[u8; 32],
) -> String {
    let mut preimage = Vec::with_capacity(SAS_LABEL.len() + pairing_id.len() + 96);
    preimage.extend_from_slice(SAS_LABEL);
    preimage.extend_from_slice(pairing_id);
    preimage.extend_from_slice(admitter_eph.as_bytes());
    preimage.extend_from_slice(applicant_eph.as_bytes());
    preimage.extend_from_slice(z);
    let digest = sha2::Sha256::digest(&preimage);
    let encoded = encode_sas(digest[..5].try_into().expect("five digest bytes"));
    let code = std::str::from_utf8(&encoded).expect("the alphabet is ASCII");
    format!("{}-{}", &code[0..4], &code[4..8])
}

/// Five raw digest bytes → 8 characters: 40 bits, five bits per
/// character, big-endian, over the unambiguous alphabet.
fn encode_sas(bytes: &[u8; 5]) -> [u8; 8] {
    let mut accumulator: u64 = 0;
    for byte in bytes {
        accumulator = (accumulator << 8) | u64::from(*byte);
    }
    let mut code = [0u8; 8];
    for (index, slot) in code.iter_mut().enumerate() {
        let shift = 35 - 5 * index as u32;
        *slot = SAS_ALPHABET[((accumulator >> shift) & 0x1F) as usize];
    }
    code
}

/// The canonical 8-character form of a SAS code (the storage/wire form;
/// the display form is 4-and-4 with a hyphen). ONE identical rule across
/// every stack: case-folded to ASCII uppercase, hyphens and ASCII
/// whitespace stripped wherever they appear (the separator is
/// presentation only — a stray hyphen position is never an error), then
/// exactly 8 characters from the unambiguous alphabet. Anything else —
/// the excluded glyphs I, L, O and U included — is a loud refusal.
pub fn sas_digits(code: &str) -> Result<String> {
    let folded: String = code
        .to_ascii_uppercase()
        .chars()
        .filter(|c| !c.is_ascii_whitespace() && *c != '-')
        .collect();
    if folded.len() != 8 || !folded.bytes().all(|b| SAS_ALPHABET.contains(&b)) {
        return Err(Error::Invalid(
            "the SAS code is 8 characters from the unambiguous alphabet".into(),
        ));
    }
    Ok(folded)
}

/// The pairing-admission message the ADMITTER signs after the human
/// compares the SAS: `pairing/v1 ‖ pairing_id(16) ‖ sas_code(8 ascii) ‖
/// applicant sig_pk ‖ applicant wrap_pk`. The backend route verifies this
/// against the admitter's REGISTERED key — the PoP that the registered
/// holder, not the enrollee, authorized the admission. The SAS confirms
/// the channel, never the enrollee; this signature is what the registry
/// records.
pub fn admission_message(
    pairing_id: &[u8; 16],
    sas_digits: &str,
    sig_pk: &[u8],
    wrap_pk: &[u8],
) -> Vec<u8> {
    let mut message = Vec::with_capacity(16 + 16 + 32 + 32 + 16);
    message.extend_from_slice(ADMISSION_LABEL);
    message.extend_from_slice(pairing_id);
    message.extend_from_slice(sas_digits.as_bytes());
    message.extend_from_slice(sig_pk);
    message.extend_from_slice(wrap_pk);
    message
}

/// One side's exchange line — the JSON the human ferries to the other
/// ceremony process: `{"public": …, "commitment": …}` (the DH halves,
/// base64url) plus the side's KEY-SET public when it has one (the
/// applicant's persistent key set is the ceremony's SUBJECT; the
/// admitter's covers it in the signed admission). The TS twin
/// emits/consumes this exact shape.
pub fn exchange_line(
    side: &PairingSide,
    key_set: Option<&crate::private::keys::KeySetPublic>,
) -> Result<String> {
    let object = serde_json::json!({
        "public": crate::private::b64::encode(side.public.as_bytes()),
        "commitment": crate::private::b64::encode(&side.commitment().0),
        "key_set": key_set,
    });
    serde_json::to_string(&object)
        .map_err(|_| Error::Invalid("the exchange line must serialize".into()))
}

/// Consume the peer's exchange line: verify the commitment (commit-then-
/// reveal), derive Z, and produce the SAS for this pairing id. The
/// revealed ephemerals feed the code in a FIXED order (the admitter's
/// first), so the caller states its role — both sides then print the
/// same code.
pub fn ceremony_sas(
    side: &PairingSide,
    admitter: bool,
    pairing_id: &[u8; 16],
    line: &str,
) -> Result<String> {
    let parsed: serde_json::Value = serde_json::from_str(line.trim())
        .map_err(|_| Error::Invalid("the peer line is not the exchange JSON".into()))?;
    let public = crate::private::b64::decode(
        parsed["public"]
            .as_str()
            .ok_or_else(|| Error::Invalid("the peer line lacks public".into()))?,
    )?;
    let commitment = crate::private::b64::decode(
        parsed["commitment"]
            .as_str()
            .ok_or_else(|| Error::Invalid("the peer line lacks commitment".into()))?,
    )?;
    let public: [u8; 32] = public
        .as_slice()
        .try_into()
        .map_err(|_| Error::Invalid("the peer public must decode to 32 bytes".into()))?;
    let commitment: [u8; 32] = commitment
        .as_slice()
        .try_into()
        .map_err(|_| Error::Invalid("the peer commitment must decode to 32 bytes".into()))?;
    let peer = XPublicKey::from(public);
    side.verify_peer(&peer, &Commitment(commitment))?;
    let z = side.shared(&peer)?;
    let (admitter_eph, applicant_eph) = if admitter {
        (&side.public, &peer)
    } else {
        (&peer, &side.public)
    };
    Ok(sas_code(pairing_id, admitter_eph, applicant_eph, &z))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The golden cross-stack vector (`golden.json`'s `sas` section):
    /// the fixed seeds, the fixed pairing id, and the code every stack
    /// must derive from them — the grouped display form and the
    /// canonical 8.
    fn golden_ceremony() -> (PairingSide, PairingSide, [u8; 16]) {
        let admitter = PairingSide::new(Some([0xA1; 32]));
        let applicant = PairingSide::new(Some([0xA2; 32]));
        let pairing_id: [u8; 16] = core::array::from_fn(|index| 0xB0 + index as u8);
        (admitter, applicant, pairing_id)
    }

    #[test]
    fn the_seeded_ceremony_is_the_cross_stack_vector() {
        // The TS twin asserts the identical literals from the same
        // fixture section; the Python mirror re-derives them
        // independently and folds the typed form through the admission.
        let (admitter, applicant, pairing_id) = golden_ceremony();
        let applicant_line = exchange_line(&applicant, None).expect("serializes");
        let admitter_line = exchange_line(&admitter, None).expect("serializes");
        let admitter_code =
            ceremony_sas(&admitter, true, &pairing_id, &applicant_line).expect("admitter");
        let applicant_code =
            ceremony_sas(&applicant, false, &pairing_id, &admitter_line).expect("applicant");
        assert_eq!(admitter_code, applicant_code);
        assert_eq!(admitter_code, "83DC-H5N9");
        assert_eq!(sas_digits(&admitter_code).expect("canonical"), "83DCH5N9");
    }

    #[test]
    fn the_domain_label_is_v2_and_feeds_the_commitment() {
        // The hard-cutover pin: the label is v2, and the commitment is
        // exactly the documented preimage over it — an accidental v1
        // regression (or a commitment-shape drift) fails here first.
        assert_eq!(SAS_LABEL, b"hypercli/sas/v2");
        assert_eq!(SAS_ALPHABET, b"0123456789ABCDEFGHJKMNPQRSTVWXYZ");
        let (admitter, _applicant, _pairing_id) = golden_ceremony();
        let mut preimage = Vec::new();
        preimage.extend_from_slice(b"hypercli/sas/v2");
        preimage.extend_from_slice(b"commit");
        preimage.extend_from_slice(admitter.public.as_bytes());
        assert_eq!(
            admitter.commitment().0[..],
            sha2::Sha256::digest(&preimage)[..]
        );
    }

    #[test]
    fn f4_matching_channels_agree_on_the_code() {
        let admitter = PairingSide::new(Some([1u8; 32]));
        let applicant = PairingSide::new(Some([2u8; 32]));
        // Commit-then-reveal: both commitments first, then reveals.
        let (a_commit, p_commit) = (admitter.commitment(), applicant.commitment());
        admitter
            .verify_peer(&applicant.public, &p_commit)
            .expect("peer commitment holds");
        applicant
            .verify_peer(&admitter.public, &a_commit)
            .expect("peer commitment holds");
        let z_a = admitter.shared(&applicant.public).expect("contributory");
        let z_p = applicant.shared(&admitter.public).expect("contributory");
        assert_eq!(z_a, z_p);
        let code_a = sas_code(b"pair-1", &admitter.public, &applicant.public, &z_a);
        let code_p = sas_code(b"pair-1", &admitter.public, &applicant.public, &z_p);
        assert_eq!(code_a, code_p);
        // 8 characters grouped 4-and-4 with a hyphen.
        assert_eq!(code_a.len(), 9);
        let groups: Vec<&str> = code_a.split('-').collect();
        assert_eq!(groups.len(), 2);
        for group in &groups {
            assert_eq!(group.len(), 4);
            assert!(group.bytes().all(|b| SAS_ALPHABET.contains(&b)));
        }
    }

    #[test]
    fn the_code_draws_from_the_32_character_alphabet() {
        // The distribution pin: across seeded ceremonies every emitted
        // character comes from the 32-character unambiguous alphabet,
        // and the whole alphabet is exercised — a biased or truncated
        // fold shows up here.
        let mut seen = std::collections::BTreeSet::new();
        for seed in 0..64u8 {
            let admitter = PairingSide::new(Some([seed; 32]));
            let applicant = PairingSide::new(Some([seed ^ 0x5A; 32]));
            let z = admitter.shared(&applicant.public).expect("contributory");
            let code = sas_code(b"distribution", &admitter.public, &applicant.public, &z);
            let canonical = sas_digits(&code).expect("canonical");
            assert_eq!(canonical.len(), 8);
            for byte in canonical.bytes() {
                assert!(SAS_ALPHABET.contains(&byte));
                seen.insert(byte);
            }
        }
        assert_eq!(seen.len(), 32, "the whole alphabet is exercised");
    }

    #[test]
    fn the_key_set_stays_out_of_the_preimage() {
        // the exchange line may carry a key
        // set (the applicant's persistent identity), and the code must
        // not move — the SAS compares the channel, never the enrollee.
        let (admitter, applicant, pairing_id) = golden_ceremony();
        let set = crate::private::keys::key_set_from_seeds([0x31; 32], [0x32; 32]);
        let bare = exchange_line(&applicant, None).expect("serializes");
        let carried = exchange_line(&applicant, Some(&set.public())).expect("serializes");
        let bare_code = ceremony_sas(&admitter, true, &pairing_id, &bare).expect("bare");
        let carried_code = ceremony_sas(&admitter, true, &pairing_id, &carried).expect("carried");
        assert_eq!(bare_code, carried_code);
    }

    #[test]
    fn the_ceremony_core_agrees_through_the_exchange_lines() {
        // B6's product path: the exchange-line ferry (the exact JSON the
        // CLI/runner/ts-cli print and consume) yields the SAME code on
        // both sides — the role parameter fixes the ephemeral order.
        let admitter = PairingSide::new(Some([3u8; 32]));
        let applicant = PairingSide::new(Some([4u8; 32]));
        let applicant_line = exchange_line(&applicant, None).expect("serializes");
        let admitter_line = exchange_line(&admitter, None).expect("serializes");
        let id = [0x11u8; 16];
        let admitter_code = ceremony_sas(&admitter, true, &id, &applicant_line).expect("admitter");
        let applicant_code =
            ceremony_sas(&applicant, false, &id, &admitter_line).expect("applicant");
        assert_eq!(admitter_code, applicant_code);
        // A forged commitment in the peer line is refused.
        let mut forged: serde_json::Value = serde_json::from_str(&applicant_line).unwrap();
        forged["commitment"] = serde_json::json!(crate::private::b64::encode(&[9u8; 32]));
        assert!(ceremony_sas(&admitter, true, &id, &forged.to_string()).is_err());
    }

    #[test]
    fn a_full_line_substitution_moves_the_sas() {
        // Gap #6 (the incident's MITM half, unpinned before): the existing
        // tests only swapped HALF the exchange line (a forged commitment).
        // A FULL substitution — the attacker's own ephemeral in a fresh,
        // self-consistent line whose commitment matches its own reveal —
        // PASSES the commitment check, but the SAS it yields is the
        // attacker-channel's code: the real applicant's code (derived
        // with the real admitter line the applicant holds) differ, and
        // the owner's typed confirmation refuses to sign. That difference is
        // the one barrier a relayed line cannot cross (F6's premise).
        let id = [0x33u8; 16];
        let admitter = PairingSide::new(Some([5u8; 32]));
        let applicant = PairingSide::new(Some([6u8; 32]));
        let applicant_line = exchange_line(&applicant, None).expect("serializes");
        let real_code = ceremony_sas(&admitter, true, &id, &applicant_line).expect("real");

        let attacker = PairingSide::new(Some([7u8; 32]));
        let attacker_line = exchange_line(&attacker, None).expect("serializes");
        let substituted = ceremony_sas(&admitter, true, &id, &attacker_line)
            .expect("self-consistent line passes the commitment check");
        assert_ne!(
            real_code, substituted,
            "a full-line substitution MUST move the SAS — identical codes would defeat the typed-code gate"
        );
    }

    #[test]
    fn the_admission_message_shape_is_pinned() {
        // The fixed vector BOTH stacks pin byte-for-byte (the cross-stack
        // signature pin; the TS twin asserts the identical bytes).
        let id = [0x11u8; 16];
        let message = admission_message(&id, "83DCH5N9", &[0x21u8; 32], &[0x22u8; 32]);
        let expected = b"hypercli/pairing/v1".to_vec();
        let mut expected = expected;
        expected.extend_from_slice(&id);
        expected.extend_from_slice(b"83DCH5N9");
        expected.extend_from_slice(&[0x21u8; 32]);
        expected.extend_from_slice(&[0x22u8; 32]);
        assert_eq!(message, expected);
    }

    #[test]
    fn normalization_accepts_the_one_identical_rule() {
        // Hyphens are stripped wherever they appear — the separator is
        // presentation only, so a stray position is never an error; the
        // case fold is ASCII-scoped; whitespace is the crate's
        // `is_ascii_whitespace` class.
        for accepted in [
            "83DCH5N9",
            "83DC-H5N9",
            "83dc-h5n9",
            " 83-DC H5\nN9\t",
            "8-3-D-C-H-5-N-9",
            "-83DCH5N9-",
            "83DC\x0CH5N9",
        ] {
            assert_eq!(
                sas_digits(accepted).expect("accepted"),
                "83DCH5N9",
                "{accepted:?}"
            );
        }
    }

    #[test]
    fn normalization_refuses_loudly_outside_the_alphabet() {
        // Too short, too long, the excluded glyphs (even case-folded:
        // the fold never invents alphabet members), punctuation,
        // non-ASCII lookalikes, and the whitespace class's deliberate
        // exclusion of the vertical tab.
        for rejected in [
            "83DCH5N",
            "83DCH5N90",
            "83DC-H5NI",
            "83DC-H5NL",
            "83DC-H5NO",
            "83DC-H5NU",
            "83dc-h5ni",
            "83DC_H5N9",
            "83DC.H5N9",
            "83DCH5N\u{131}",
            "83DCH5N\u{17F}",
            "83DCH5N\u{C9}",
            "83DC\x0BH5N9",
            "",
            "--------",
        ] {
            assert!(sas_digits(rejected).is_err(), "{rejected:?} must not parse");
        }
    }

    #[test]
    fn f4_a_relay_altering_either_key_set_fails_the_code() {
        let admitter = PairingSide::new(Some([1u8; 32]));
        let applicant = PairingSide::new(Some([2u8; 32]));
        let z = admitter.shared(&applicant.public).expect("contributory");
        let real = sas_code(b"pair-1", &admitter.public, &applicant.public, &z);
        // A MITM substitutes its own ephemeral for the applicant's side.
        let mitm = PairingSide::new(Some([3u8; 32]));
        let z_mitm = admitter.shared(&mitm.public).expect("contributory");
        let forged = sas_code(b"pair-1", &admitter.public, &mitm.public, &z_mitm);
        assert_ne!(
            real, forged,
            "the displayed code changes — the human catches it"
        );
        // And the commitment refuses the substituted key.
        let mitm_commit = mitm.commitment();
        assert!(applicant.verify_peer(&mitm.public, &mitm_commit).is_ok());
        assert!(admitter
            .verify_peer(&mitm.public, &applicant.commitment())
            .is_err());
    }

    #[test]
    fn f4_small_order_ephemeral_aborts_the_pairing() {
        let admitter = PairingSide::new(Some([1u8; 32]));
        // The all-zero "public key" is the canonical small-order input.
        let zero = XPublicKey::from([0u8; 32]);
        assert!(
            admitter.shared(&zero).is_err(),
            "N2: a low-order ephemeral aborts"
        );
    }
}
