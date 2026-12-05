use super::*;
use jsonwebtoken::{
    decode, encode, get_current_timestamp, Algorithm, DecodingKey, EncodingKey, Header, Validation,
};

/// Exists only for the lifetime of one publisher control loop.
pub(super) struct Signer([u8; 32]);

pub(super) struct Grant {
    nonce: Uuid,
    agent: Uuid,
    requested: Resource,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn expired_mismatched_and_prior_connection_tokens_cannot_authorize() {
        let signer = Signer::new().unwrap();
        let notice = HostRequestNotice {
            agent: Uuid::new_v4(),
            handle: Uuid::new_v4(),
            session_id: Uuid::new_v4(),
            request_id: Uuid::new_v4(),
            operation: Resource::Connect {
                port: 9223.try_into().unwrap(),
            },
        };
        let (grant, token) = signer.mint(&notice, &notice.operation).unwrap();
        assert!(check_connect_transport(&token, &notice.operation).is_ok());
        assert!(check_connect_transport("hyper_api_broad", &notice.operation).is_err());
        assert!(check_connect_transport(
            &token,
            &Resource::Connect {
                port: 9224.try_into().unwrap(),
            }
        )
        .is_err());
        let mut frame = json!({"agent":notice.agent,"operation":notice.operation,"approval":token});
        assert!(Signer::new()
            .unwrap()
            .verify(&grant, &notice.operation, &frame)
            .is_err());
        let right = frame["approval"].take();
        for (nonce, exp) in [
            (Uuid::new_v4(), get_current_timestamp() + 300),
            (grant.nonce, get_current_timestamp()),
        ] {
            let payload = claims(notice.agent, &notice.operation, nonce, exp).unwrap();
            frame["approval"] = json!(encode(
                &Header::new(Algorithm::HS256),
                &payload,
                &EncodingKey::from_secret(&signer.0)
            )
            .unwrap());
            assert!(signer.verify(&grant, &notice.operation, &frame).is_err());
        }
        frame["approval"] = right;
        assert!(signer.verify(&grant, &notice.operation, &frame).is_ok());
    }
}

fn claims(agent: Uuid, operation: &Resource, nonce: Uuid, exp: u64) -> Result<Value> {
    let mut payload = serde_json::to_value(operation)?;
    let kind = payload.as_object_mut().unwrap().remove("kind").unwrap();
    payload["op"] = kind;
    payload["sub"] = json!(format!("agent:{agent}"));
    payload["exp"] = json!(exp);
    payload["jti"] = json!(nonce);
    Ok(payload)
}

/// Limit what we put in a URL. Only the publisher can authenticate the signature.
pub(super) fn check_connect_transport(token: &str, operation: &Resource) -> Result<()> {
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
    let (_, signature) = token.rsplit_once('.').ok_or(HostError::Unavailable)?;
    if signature.len() != 43 || URL_SAFE_NO_PAD.decode(signature).is_err() {
        return Err(HostError::Unavailable);
    }
    let data = jsonwebtoken::dangerous::insecure_decode::<Value>(token)
        .map_err(|_| HostError::Unavailable)?;
    let payload = data.claims;
    let agent = payload["sub"]
        .as_str()
        .and_then(|sub| sub.strip_prefix("agent:"))
        .and_then(|id| Uuid::parse_str(id).ok())
        .ok_or(HostError::Unavailable)?;
    let nonce =
        serde_json::from_value(payload["jti"].clone()).map_err(|_| HostError::Unavailable)?;
    let exp = payload["exp"].as_u64().ok_or(HostError::Unavailable)?;
    let now = get_current_timestamp();
    if data.header.alg != Algorithm::HS256
        || exp <= now
        || exp > now + 360
        || !matches!(operation, Resource::Connect { .. })
        || payload != claims(agent, operation, nonce, exp)?
    {
        return Err(HostError::Unavailable);
    }
    Ok(())
}

impl Signer {
    pub fn new() -> Result<Self> {
        let mut secret = [0; 32];
        getrandom::fill(&mut secret).map_err(failed)?;
        Ok(Self(secret))
    }

    pub fn mint(&self, notice: &HostRequestNotice, prepared: &Resource) -> Result<(Grant, String)> {
        let grant = Grant {
            nonce: Uuid::new_v4(),
            agent: notice.agent,
            requested: notice.operation.clone(),
        };
        let payload = claims(
            grant.agent,
            prepared,
            grant.nonce,
            get_current_timestamp() + 300,
        )?;
        let token = encode(
            &Header::new(Algorithm::HS256),
            &payload,
            &EncodingKey::from_secret(&self.0),
        )
        .map_err(failed)?;
        Ok((grant, token))
    }

    pub fn verify(&self, grant: &Grant, prepared: &Resource, frame: &Value) -> Result<SystemTime> {
        let agent: Uuid = serde_json::from_value(frame["agent"].clone())?;
        let requested: Resource = serde_json::from_value(frame["operation"].clone())?;
        if agent != grant.agent || requested != grant.requested {
            return Err(HostError::Unavailable);
        }
        let mut validation = Validation::new(Algorithm::HS256);
        validation.leeway = 0;
        let payload = decode::<Value>(
            field(frame, "approval")?,
            &DecodingKey::from_secret(&self.0),
            &validation,
        )
        .map_err(|_| HostError::Unavailable)?
        .claims;
        let exp = payload["exp"].as_u64().ok_or(HostError::Unavailable)?;
        if exp <= get_current_timestamp() || payload != claims(agent, prepared, grant.nonce, exp)? {
            return Err(HostError::Unavailable);
        }
        UNIX_EPOCH
            .checked_add(Duration::from_secs(exp))
            .ok_or(HostError::Unavailable)
    }
}
