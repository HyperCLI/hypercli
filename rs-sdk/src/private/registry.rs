//! Owner-scoped key registry. An authenticated snapshot supplies public
//! keys, account, generation and consumption. Only the pairing signature
//! authenticates the binding between an approver and applicant.
use super::{
    b64,
    keys::{self, KeySetPrivate, KeySetPublic},
    sas, sign, Error, PinnedView, Result,
};
use serde::Deserialize;
use serde_json::Value;
use uuid::Uuid;
mod transport;
pub use transport::Registry;

fn canonical_uuid<'de, D: serde::Deserializer<'de>>(d: D) -> std::result::Result<Uuid, D::Error> {
    let s = String::deserialize(d)?;
    Uuid::parse_str(&s)
        .ok()
        .filter(|id| id.to_string() == s)
        .ok_or_else(|| serde::de::Error::custom("Expected a canonical UUID"))
}

fn algorithm<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> std::result::Result<Option<String>, D::Error> {
    String::deserialize(d).map(Some)
}

#[derive(Clone, Deserialize)]
pub struct Device {
    #[serde(default)]
    pub(crate) created_at: Option<String>,
    #[serde(deserialize_with = "canonical_uuid")]
    pub generation_uid: Uuid,
    #[serde(deserialize_with = "canonical_uuid")]
    pub key_set_id: Uuid,
    pub kind: String,
    // Missing is not equivalent to explicit null for these registry facts.
    pub runner_id: Value,
    #[serde(default)]
    pub agent_id: Option<String>,
    #[serde(default)]
    pub label: String,
    pub p0: bool,
    pub p0_generation: u32,
    #[serde(flatten)]
    pub public: KeySetPublic,
    pub revoked_at: Value,
    #[serde(default, deserialize_with = "algorithm")]
    sig_alg: Option<String>,
    #[serde(default, deserialize_with = "algorithm")]
    wrap_alg: Option<String>,
}

impl Device {
    fn bound_agent(&self) -> bool {
        self.kind == "agent"
            && !self.p0
            && self.runner_id.is_null()
            && self
                .agent_id
                .as_deref()
                .is_some_and(|s| Uuid::parse_str(s).is_ok_and(|id| id.to_string() == s))
    }

    pub fn live(&self) -> bool {
        self.revoked_at.is_null()
    }
    fn client(&self) -> bool {
        !self.p0 && self.runner_id.is_null() && matches!(self.kind.as_str(), "cli" | "app")
    }
}

#[derive(Deserialize)]
pub struct Generation {
    #[serde(deserialize_with = "canonical_uuid")]
    pub uid: Uuid,
    pub generation: u32,
    pub invalidated_at: Value,
}

#[derive(Deserialize)]
pub struct Admission {
    #[serde(deserialize_with = "canonical_uuid")]
    pub pairing_id: Uuid,
    pub admitter_sig_kid: String,
    pub applicant_sig_kid: String,
    pub applicant_wrap_kid: String,
    pub applicant_sig_pk: String,
    pub applicant_wrap_pk: String,
    pub sas_digits: String,
    pub admission_sig: Option<String>,
    pub consumed_at: Value,
}

fn checked(public: &KeySetPublic) -> Result<([u8; 32], [u8; 32])> {
    let (sig, wrap) = keys::validated_public_bytes(&public.sig_pk, &public.wrap_pk)?;
    if keys::kid(&sig) != public.sig_kid || keys::kid(&wrap) != public.wrap_kid {
        return Err(Error::RefusedKeySet);
    }
    Ok((sig, wrap))
}

impl Admission {
    /// Validate the signed material independently of registration or consumption.
    pub fn verify(&self, signer: &KeySetPublic, applicant: &KeySetPublic) -> Result<()> {
        if self.admitter_sig_kid != signer.sig_kid
            || self.applicant_sig_kid != applicant.sig_kid
            || self.applicant_wrap_kid != applicant.wrap_kid
            || self.applicant_sig_pk != applicant.sig_pk
            || self.applicant_wrap_pk != applicant.wrap_pk
            || signer.sig_kid == applicant.sig_kid
            || signer.wrap_kid == applicant.wrap_kid
            || sas::sas_digits(&self.sas_digits)? != self.sas_digits
        {
            return Err(Error::RefusedKeySet);
        }
        let (key, _) = checked(signer)?;
        let (sig, wrap) = checked(applicant)?;
        let signature = b64::decode(self.admission_sig.as_deref().ok_or(Error::Crypto)?)?
            .try_into()
            .map_err(|_| Error::Encoding)?;
        sign::verify_strict(
            &key,
            &signature,
            &sas::admission_message(self.pairing_id.as_bytes(), &self.sas_digits, &sig, &wrap),
        )
    }
}

#[derive(Deserialize)]
pub struct Audit {
    #[serde(deserialize_with = "canonical_uuid")]
    pub account: Uuid,
    pub key_sets: Vec<Device>,
    pub generations: Vec<Generation>,
    pub pairing_admissions: Vec<Admission>,
    #[serde(default)]
    pub pairing_intents: Vec<Value>,
    #[serde(default)]
    pub session_inventories: Vec<Value>,
    #[serde(default)]
    pub heal_intents: Vec<Value>,
}

impl Audit {
    /// Registration alone suffices only for the unique first client. Later
    /// clients must link back to it through signed, consumed pairing records.
    pub(super) fn room_device(&self, kid: &str) -> Result<&Device> {
        let holder = self.active(kid)?;
        self.verify_room_chain(holder)?;
        Ok(holder)
    }

    /// Retired issuers may authenticate a previously addressed wrap. Only
    /// the local holder's own signed approval can restore an outgoing pin.
    /// Do not persist this observation or use it for new recipient selection.
    pub(super) fn room_wrap_pins(
        &self,
        local: &KeySetPublic,
        saved: &PinnedView,
        kid: &str,
    ) -> Result<PinnedView> {
        let mut pins = saved.clone();
        let issuer = self.unique(kid)?;
        if issuer.generation_uid != self.generation()?.uid
            || issuer.agent_id.is_some()
            || !issuer.runner_id.is_null()
        {
            return Err(Error::RefusedKeySet);
        }
        if !issuer.live() && !saved.accepts(kid) {
            self.verify_room_chain(issuer)?;
            let edge = self
                .pairing_admissions
                .iter()
                .find(|edge| {
                    !edge.consumed_at.is_null()
                        && edge.applicant_sig_kid == kid
                        && edge.admitter_sig_kid == local.sig_kid
                })
                .ok_or(Error::UnrecognizedWrap)?;
            edge.verify(local, &issuer.public)?;
            pins.add_member(kid.to_owned());
        }
        Ok(pins)
    }

    fn verify_room_chain(&self, holder: &Device) -> Result<()> {
        if holder.kind != "cli" || !holder.client() {
            return Err(Error::RefusedKeySet);
        }
        let stamp = |value: Option<&str>| {
            chrono::DateTime::parse_from_rfc3339(value.ok_or(Error::RefusedKeySet)?)
                .map_err(|_| Error::RefusedKeySet)
        };
        let mut clients = self
            .key_sets
            .iter()
            .filter(|r| r.kind != "agent" && r.generation_uid == holder.generation_uid)
            .map(|r| Ok((stamp(r.created_at.as_deref())?, r)))
            .collect::<Result<Vec<_>>>()?;
        clients.sort_by_key(|(time, _)| *time);
        let root = clients.first().ok_or(Error::RefusedKeySet)?;
        if clients.get(1).is_some_and(|r| r.0 == root.0) {
            return Err(Error::RefusedKeySet);
        }
        let mut current = holder;
        for _ in 0..clients.len() {
            if current.key_set_id == root.1.key_set_id {
                return Ok(());
            }
            let mut matching = self.pairing_admissions.iter().filter(|edge| {
                !edge.consumed_at.is_null() && edge.applicant_sig_kid == current.public.sig_kid
            });
            let edge = matching.next().ok_or(Error::RefusedKeySet)?;
            let issuer = self.unique(&edge.admitter_sig_kid)?;
            let at = stamp(edge.consumed_at.as_str())?;
            if matching.next().is_some()
                || !issuer.client()
                || issuer.generation_uid != holder.generation_uid
                || stamp(issuer.created_at.as_deref())? > at
                || stamp(current.created_at.as_deref())? < at
                || (!issuer.live() && stamp(issuer.revoked_at.as_str())? <= at)
            {
                return Err(Error::RefusedKeySet);
            }
            edge.verify(&issuer.public, &current.public)?;
            current = issuer;
        }
        Err(Error::RefusedKeySet)
    }

    /// Only `Ok(None)` permits initial registration on deliberate first use.
    /// A fresh private session may already have stamped generation one.
    /// Missing custody on an established account must never mint a replacement.
    pub fn first_use(&self, local: Option<&KeySetPublic>) -> Result<Option<&Device>> {
        if self.key_sets.iter().all(Device::bound_agent)
            && self.pairing_admissions.is_empty()
            && (self.generations.is_empty()
                || (self.generations.len() == 1 && self.generation()?.generation == 1))
        {
            return Ok(None);
        }
        let local = local.ok_or(Error::RefusedKeySet)?;
        let row = self.active(&local.sig_kid)?;
        if !row.client() || row.public != *local {
            return Err(Error::RefusedKeySet);
        }
        Ok(Some(row))
    }

    /// Select a single pending request. Never silently choose between applicants.
    pub fn request(&self, id: Option<Uuid>) -> Result<&Value> {
        let mut rows = self
            .pairing_intents
            .iter()
            .filter(|row| id.is_none_or(|id| row["pairing_id"] == id.to_string()));
        match (rows.next(), rows.next()) {
            (Some(row), None)
                if row["pairing_id"]
                    .as_str()
                    .is_some_and(|s| Uuid::parse_str(s).is_ok_and(|id| id.to_string() == s)) =>
            {
                Ok(row)
            }
            _ => Err(Error::Invalid(
                "Expected one matching pairing request".into(),
            )),
        }
    }

    pub fn generation(&self) -> Result<&Generation> {
        let mut live = self
            .generations
            .iter()
            .filter(|g| g.invalidated_at.is_null());
        let g = live.next().ok_or(Error::GenerationRegression)?;
        if live.next().is_some()
            || g.generation == 0
            || self.generations.iter().any(|other| {
                !other.invalidated_at.is_null()
                    && (other.uid == g.uid || other.generation >= g.generation)
            })
        {
            return Err(Error::GenerationRegression);
        }
        Ok(g)
    }

    /// Historical verification may include a revoked key. Never use this
    /// lookup to authorize a new grant.
    pub fn signer(&self, kid: &str) -> Result<([u8; 32], &'static str)> {
        self.history_signer(kid, None)
    }

    /// Agent signing authority is confined to content from this participant.
    pub fn history_signer(
        &self,
        kid: &str,
        agent_id: Option<&str>,
    ) -> Result<([u8; 32], &'static str)> {
        let row = self.unique(kid)?;
        if row.kind == "agent" && row.agent_id.as_deref() != agent_id {
            return Err(Error::RefusedKeySet);
        }
        let status = match &row.revoked_at {
            Value::Null => "verified",
            Value::String(s) if chrono::DateTime::parse_from_rfc3339(s).is_ok() => {
                "verified-revoked"
            }
            _ => return Err(Error::RefusedKeySet),
        };
        Ok((checked(&row.public)?.0, status))
    }

    fn unique(&self, kid: &str) -> Result<&Device> {
        let row = self
            .key_sets
            .iter()
            .find(|r| r.public.sig_kid == kid)
            .ok_or(Error::RefusedKeySet)?;
        if self
            .key_sets
            .iter()
            .filter(|r| {
                r.key_set_id == row.key_set_id
                    || r.public.sig_kid == kid
                    || r.public.wrap_kid == row.public.wrap_kid
                    || r.public.sig_pk == row.public.sig_pk
                    || r.public.wrap_pk == row.public.wrap_pk
            })
            .count()
            != 1
            || (if row.kind == "agent" {
                !row.bound_agent()
            } else {
                row.agent_id.is_some()
            })
            || row.sig_alg.as_deref().is_some_and(|s| s != "ed25519")
            || row
                .wrap_alg
                .as_deref()
                .is_some_and(|s| s != "dhkem-x25519-hkdfsha256-chacha20poly1305")
        {
            return Err(Error::RefusedKeySet);
        }
        Ok(row)
    }

    /// Revalidate the exact approved wrap key. Never follow a replacement.
    pub fn agent_recipient(&self, agent_id: Uuid, wrap_kid: &str) -> Result<&Device> {
        let id = agent_id.to_string();
        let mut rows = self
            .key_sets
            .iter()
            .filter(|row| row.live() && row.agent_id.as_ref() == Some(&id));
        let row = rows.next().ok_or(Error::RefusedKeySet)?;
        if rows.next().is_some() || !row.bound_agent() || row.public.wrap_kid != wrap_kid {
            return Err(Error::RefusedKeySet);
        }
        self.active(&row.public.sig_kid)
    }

    pub fn active(&self, kid: &str) -> Result<&Device> {
        let row = self.unique(kid)?;
        if !row.live() || row.generation_uid != self.generation()?.uid {
            return Err(Error::RefusedKeySet);
        }
        checked(&row.public)?;
        Ok(row)
    }

    /// Verify a particular admission, including before registration when
    /// the applicant has no registry row yet.
    pub fn admission(
        &self,
        id: Uuid,
        applicant: &KeySetPublic,
        consumed: bool,
    ) -> Result<&Admission> {
        let mut matches = self
            .pairing_admissions
            .iter()
            .filter(|r| r.pairing_id == id);
        let row = matches.next().ok_or(Error::RefusedKeySet)?;
        let signer = self.active(&row.admitter_sig_kid)?;
        if matches.next().is_some() || !signer.client() {
            return Err(Error::RefusedKeySet);
        }
        row.verify(&signer.public, applicant)?;
        if consumed {
            let device = self.active(&applicant.sig_kid)?;
            let runner = device.kind == "runner"
                && !device.p0
                && device
                    .runner_id
                    .as_str()
                    .is_some_and(|s| Uuid::parse_str(s).is_ok_and(|id| id.to_string() == s));
            if row
                .consumed_at
                .as_str()
                .is_none_or(|s| chrono::DateTime::parse_from_rfc3339(s).is_err())
                || self.pairing_admissions.iter().any(|other| {
                    other.pairing_id != id
                        && !other.consumed_at.is_null()
                        && (other.applicant_sig_kid == row.applicant_sig_kid
                            || other.applicant_wrap_kid == row.applicant_wrap_kid)
                })
                || &device.public != applicant
                || !(runner || device.client())
                || (id.as_fields().2 == 0x8087 && !runner)
                || (id.as_fields().2 == 0x8088 && device.kind != "cli")
            {
                return Err(Error::RefusedKeySet);
            }
        } else if !row.consumed_at.is_null() {
            return Err(Error::RefusedKeySet);
        }
        Ok(row)
    }

    pub fn observe_recovery(&self, pins: &mut PinnedView) -> Result<()> {
        let mut roots = self
            .key_sets
            .iter()
            .filter(|r| r.live() && (r.p0 || r.kind == "recovery"));
        let Some(root) = roots.next() else {
            if pins.p0_kid.is_some() {
                return Err(Error::GenerationRegression);
            }
            return pins.observe_p0(0, None);
        };
        self.active(&root.public.sig_kid)?;
        if roots.next().is_some()
            || !root.p0
            || root.kind != "recovery"
            || !root.runner_id.is_null()
            || root.p0_generation != self.generation()?.generation
            || (pins.p0_generation == root.p0_generation
                && pins
                    .p0_kid
                    .as_ref()
                    .is_some_and(|kid| kid != &root.public.sig_kid))
        {
            return Err(Error::GenerationRegression);
        }
        pins.observe_p0(root.p0_generation, Some(root.public.sig_kid.clone()))
    }

    /// Derive signer trust from direct, consumed pairings of this exact
    /// custody. This copy is for verification only, never recipient discovery.
    pub fn resolve(
        &self,
        holder: &KeySetPrivate,
        saved: &PinnedView,
        account: Option<Uuid>,
        generation_uid: Option<Uuid>,
    ) -> Result<PinnedView> {
        let local = holder.public();
        let anchor = self.generation()?;
        let device = self.active(&local.sig_kid)?;
        if device.kind == "agent"
            || account.is_some_and(|id| id != self.account)
            || generation_uid.is_some_and(|id| id != anchor.uid)
            || device.public != local
        {
            return Err(Error::RefusedKeySet);
        }
        let mut pins = saved.clone();
        self.observe_recovery(&mut pins)?;
        for row in &self.pairing_admissions {
            let outgoing = row.admitter_sig_kid == local.sig_kid;
            if !outgoing && row.applicant_sig_kid != local.sig_kid {
                continue;
            }
            let Ok(applicant) = self.unique(&row.applicant_sig_kid) else {
                continue;
            };
            if self
                .admission(row.pairing_id, &applicant.public, true)
                .is_ok()
            {
                pins.add_member(if outgoing {
                    row.applicant_sig_kid.clone()
                } else {
                    row.admitter_sig_kid.clone()
                });
            }
        }
        Ok(pins)
    }
}
