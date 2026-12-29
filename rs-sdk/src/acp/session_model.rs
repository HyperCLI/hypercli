use super::{AcpClient, AcpError, SessionConfigOption};
use crate::{
    rooms::identity_or_self, HyperCliClient, HyperCliError, SessionParticipant, SessionRecord,
};
use serde::Deserialize;
use thiserror::Error;

/// One advertised value. Only `value` identifies a model on the wire.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
pub struct SessionModelChoice {
    pub value: String,
    pub name: String,
}

/// A model selector from one native catalog. Grouped choices retain wire order.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SessionModelCatalog {
    pub config_id: String,
    pub current_value: String,
    pub choices: Vec<SessionModelChoice>,
}

#[derive(Debug, Error)]
pub enum SessionModelError {
    #[error(transparent)]
    Platform(#[from] HyperCliError),
    #[error(transparent)]
    Acp(#[from] AcpError),
    #[error("select exactly one bound agent; Rooms require an explicit agent")]
    Binding,
    #[error("no unambiguous model selector with advertised choices on this attachment")]
    Unavailable,
    #[error("the requested model is not a unique advertised value")]
    Choice,
    #[error("a model selection is already in progress for this session and agent")]
    Busy,
    #[error("session binding or model choices changed; rediscover before selecting")]
    Changed,
    #[error("model change outcome unknown; check the session before retrying")]
    Interrupted(#[source] AcpError),
    #[error("model change could not be verified against session detail")]
    Verification(#[source] HyperCliError),
    #[error("the current attachment and persisted binding did not confirm the requested model")]
    Unconfirmed,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Choices {
    Flat(Vec<SessionModelChoice>),
    Grouped(Vec<Group>),
}

#[derive(Deserialize)]
struct Group {
    #[serde(rename = "group")]
    _id: String,
    #[serde(rename = "name")]
    _name: String,
    options: Vec<SessionModelChoice>,
}

impl SessionModelCatalog {
    fn from_options(options: &[SessionConfigOption]) -> Option<Self> {
        let mut models = options.iter().filter(|o| o.category() == Some("model"));
        let SessionConfigOption::Select {
            id,
            current_value,
            options: values,
            ..
        } = models.next()?
        else {
            return None;
        };
        if models.next().is_some() || options.iter().filter(|o| o.id() == id).count() != 1 {
            return None;
        }
        let choices = match Choices::deserialize(values).ok()? {
            Choices::Flat(choices) => choices,
            Choices::Grouped(groups) => {
                groups.into_iter().flat_map(|group| group.options).collect()
            }
        };
        (!choices.is_empty()).then(|| Self {
            config_id: id.clone(),
            current_value: current_value.clone(),
            choices,
        })
    }

    fn advertises(&self, value: &str) -> bool {
        self.choices
            .iter()
            .filter(|choice| choice.value == value)
            .count()
            == 1
    }
}

#[derive(PartialEq, Eq)]
struct Binding {
    session: String,
    agent: String,
    native: String,
    room: bool,
}

impl Binding {
    fn resolve<'a>(
        row: &'a SessionRecord,
        session: &str,
        agent: Option<&str>,
    ) -> Option<(Self, &'a SessionParticipant)> {
        let room = row.meta.contains_key("room");
        let agents = row.participants.iter().filter(|p| p.kind == "agent");
        if row.id != session || (room && agent.is_none()) || (!room && agents.clone().count() != 1)
        {
            return None;
        }
        let mut selected = agents.filter(|p| agent.is_none_or(|id| id == p.participant_id));
        let leg = selected.next()?;
        let native = leg
            .internal_session_id
            .as_ref()
            .filter(|id| !id.trim().is_empty())?;
        if selected.next().is_some() || leg.participant_id.trim().is_empty() {
            return None;
        }
        Some((
            Self {
                session: row.id.clone(),
                agent: leg.participant_id.clone(),
                native: native.clone(),
                room,
            },
            leg,
        ))
    }

    fn persisted(&self, row: &SessionRecord) -> Option<SessionModelCatalog> {
        let (current, leg) = Self::resolve(row, &self.session, Some(&self.agent))?;
        if current != *self {
            return None;
        }
        let config = leg.native_config.as_ref()?;
        let options = config.get("configOptions")?;
        SessionModelCatalog::from_options(&super::parse_config_options(options))
    }
}

// Only the target reservation spans awaits. Dropping the future releases it too.
struct Selection<'a> {
    api: &'a HyperCliClient,
    target: (String, String),
}

impl Drop for Selection<'_> {
    fn drop(&mut self) {
        self.api
            .model_selections
            .lock()
            .unwrap()
            .remove(&self.target);
    }
}

/// A single-use selector tied to one initialized managed ACP connection.
/// Dropping it releases the client attachment without closing the native session.
pub struct SessionModel<'a> {
    api: &'a HyperCliClient,
    acp: AcpClient,
    binding: Binding,
    catalog: SessionModelCatalog,
}

impl HyperCliClient {
    /// Discover a fresh model catalog for an existing public session. Supply
    /// the exact agent for a Room; a DM can infer its sole agent. This reads
    /// session detail, which can advance the user's read receipt to the head.
    /// No launch default or persisted-only model list is used for discovery.
    pub async fn discover_session_model(
        &self,
        session_id: &str,
        agent_id: Option<&str>,
    ) -> Result<SessionModel<'_>, SessionModelError> {
        let session = identity_or_self(session_id);
        let agent = agent_id.map(identity_or_self);
        let row = self.sessions().get_session(&session).await?;
        let (binding, _) =
            Binding::resolve(&row, &session, agent.as_deref()).ok_or(SessionModelError::Binding)?;
        let sessions = self.sessions();
        let setup = if binding.room {
            sessions.get_room_setup(&session, &binding.agent).await?
        } else {
            sessions.get_setup(&session, &binding.agent).await?
        }
        .setup;
        let acp = self.connect_deployment_acp(&binding.agent).await?;
        acp.initialize().await?;
        let (cwd, servers) = match setup {
            Some(setup) => (setup.cwd, setup.mcp_servers),
            None => (acp.session_cwd(&session).await?, Vec::new()),
        };
        // A missing resume field normally leaves the low-level cache intact.
        // Only a notification during this resume can supply it here.
        let started = acp.session_config_options.lock().unwrap().revision;
        let reply = acp
            .resume_session_with_mcp_servers(&cwd, &session, Some(&servers))
            .await?;
        let catalog = {
            let retained = acp.session_config_options.lock().unwrap();
            let (revision, options) = retained
                .sessions
                .get(&session)
                .ok_or(SessionModelError::Unavailable)?;
            if *revision <= started && reply.get("configOptions").is_none() {
                return Err(SessionModelError::Unavailable);
            }
            SessionModelCatalog::from_options(options).ok_or(SessionModelError::Unavailable)?
        };
        Ok(SessionModel {
            api: self,
            acp,
            binding,
            catalog,
        })
    }

    /// Discover and immediately select one exact advertised value. Session
    /// detail reads may advance the user's read receipt. Concurrent selection
    /// on this client for the same session and agent returns `Busy`. No retries.
    pub async fn set_session_model(
        &self,
        session_id: &str,
        agent_id: Option<&str>,
        model_id: &str,
    ) -> Result<SessionModelCatalog, SessionModelError> {
        self.discover_session_model(session_id, agent_id)
            .await?
            .select(model_id)
            .await
    }
}

impl SessionModel<'_> {
    /// Snapshot from discovery. Selection checks it again before writing.
    pub fn catalog(&self) -> &SessionModelCatalog {
        &self.catalog
    }

    /// Select once on this attachment. Rechecking session detail before and
    /// after a change can advance the user's read receipt. Confirmation is a
    /// point-in-time observation; another client can subsequently change it.
    /// Overlapping selections on this client for the same session and agent
    /// return [`SessionModelError::Busy`] until verification finishes.
    pub async fn select(self, value: &str) -> Result<SessionModelCatalog, SessionModelError> {
        if !self.catalog.advertises(value) {
            return Err(SessionModelError::Choice);
        }
        let session = &self.binding.session;
        let target = (session.clone(), self.binding.agent.clone());
        if !self
            .api
            .model_selections
            .lock()
            .unwrap()
            .insert(target.clone())
        {
            return Err(SessionModelError::Busy);
        }
        let _selection = Selection {
            api: self.api,
            target,
        };
        let row = self.api.sessions().get_session(session).await?;
        if self.binding.persisted(&row).as_ref() != Some(&self.catalog) {
            return Err(SessionModelError::Changed);
        }
        self.acp.require_connection()?;
        // Pin notification precedence to the same snapshot used for selection.
        // A later notice must win even if it races the write or REST readback.
        let started = {
            let retained = self.acp.session_config_options.lock().unwrap();
            if retained
                .get(session)
                .and_then(|v| SessionModelCatalog::from_options(v))
                .as_ref()
                != Some(&self.catalog)
            {
                return Err(SessionModelError::Changed);
            }
            retained.revision
        };
        if self.catalog.current_value == value {
            return Ok(self.catalog);
        }
        self.acp
            .set_config_option_since(session, &self.catalog.config_id, value, started)
            .await
            .map_err(|error| match error {
                AcpError::Request { .. } | AcpError::Startup { .. } => {
                    SessionModelError::Acp(error)
                }
                _ => SessionModelError::Interrupted(error),
            })?;
        let row = self
            .api
            .sessions()
            .get_session(session)
            .await
            .map_err(SessionModelError::Verification)?;
        let persisted = self
            .binding
            .persisted(&row)
            .ok_or(SessionModelError::Unconfirmed)?;
        let retained = self.acp.session_config_options.lock().unwrap();
        if persisted.config_id != self.catalog.config_id
            || persisted.current_value != value
            || !persisted.advertises(value)
            || retained
                .get(session)
                .and_then(|v| SessionModelCatalog::from_options(v))
                .as_ref()
                != Some(&persisted)
        {
            return Err(SessionModelError::Unconfirmed);
        }
        Ok(persisted)
    }
}
