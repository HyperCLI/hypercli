//! Signed product goals use the v2 user record with a distinct authenticated kind.
use super::aad::IdentityHalf;
use super::keys::KeySetPrivate;
use super::ops::{self, SealedPrompt, SessionContext};
use super::record::EpochKey;
use super::{b64, Error, Result};

fn identity() -> IdentityHalf {
    IdentityHalf {
        kind: Some("goal".into()),
        ..Default::default()
    }
}

fn validate(text: &str) -> Result<()> {
    if text.trim().is_empty() || text.contains('\0') || text.encode_utf16().count() > 4000 {
        return Err(Error::Invalid("invalid goal".into()));
    }
    Ok(())
}

pub fn seal(
    key: &EpochKey,
    context: &SessionContext,
    holder: &KeySetPrivate,
    idx: u64,
    text: &str,
) -> Result<SealedPrompt> {
    validate(text)?;
    ops::encrypt_user_turn(key, context, holder, idx, identity(), text.as_bytes())
}

/// The caller resolves the current human signer in its admitted roster.
pub fn open(
    key: &EpochKey,
    context: &SessionContext,
    record: &SealedPrompt,
    signer: &[u8; 32],
) -> Result<String> {
    if record.leg.v != 2 || record.leg.epoch != context.epoch || record.leg.idx >= 1 << 20 {
        return Err(Error::Fenced);
    }
    let bytes = ops::decrypt_user_turn(
        key,
        context,
        &record.leg,
        identity(),
        &b64::decode(&record.ciphertext)?,
        signer,
    )?;
    let text = String::from_utf8(bytes).map_err(|_| Error::Invalid("invalid goal".into()))?;
    validate(&text)?;
    Ok(text)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_a_current_goal_with_the_right_signer_opens() {
        let holder = crate::private::keys::generate_key_set().unwrap();
        let pk = holder.signing_key().verifying_key().to_bytes();
        let key = EpochKey::mint().unwrap();
        let mut context = SessionContext {
            session_uuid: [1; 16],
            wire_session_id: uuid::Uuid::from_bytes([1; 16]).to_string(),
            epoch: 2,
        };
        let record = seal(&key, &context, &holder, 1, "Fix the build").unwrap();
        assert_eq!(open(&key, &context, &record, &pk).unwrap(), "Fix the build");
        assert!(open(&key, &context, &record, &[0; 32]).is_err());
        let ordinary = ops::encrypt_user_turn(
            &key,
            &context,
            &holder,
            2,
            IdentityHalf::default(),
            b"ordinary prompt",
        )
        .unwrap();
        assert!(open(&key, &context, &ordinary, &pk).is_err());
        context.epoch += 1;
        assert!(open(&key, &context, &record, &pk).is_err());
    }
}
