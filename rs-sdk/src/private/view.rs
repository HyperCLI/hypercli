// SPDX-License-Identifier: Apache-2.0
// Adapted for the HyperCLI Rust SDK.
//! Pinned views and the `p0_generation` fence (N4): a holder's pinned
//! view is **chain-observed members ∪ {the registry's current-generation
//! key 0}**, fenced by generation. Trust grows only through signed
//! admissions; the key-0 disjunct is the account-auth channel (loud,
//! write-only, one slot). Monotonicity: a holder refuses a served LOWER
//! generation than it has persisted (a malicious backend replaying an old
//! generation must not re-admit a superseded key 0). Views never shrink —
//! revocation is a wrap-set event, never a trust-removal event.

use crate::private::{Error, Result};
use std::collections::BTreeSet;

/// A holder's pinned view.
#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct PinnedView {
    /// Chain-observed member kids (base64url strings).
    pub members: BTreeSet<String>,
    /// The current-generation key 0's kid, when observed.
    pub p0_kid: Option<String>,
    /// The highest `p0_generation` seen (starts at 0 = none).
    pub p0_generation: u32,
}

impl PinnedView {
    /// An empty view.
    pub fn new() -> Self {
        Self::default()
    }

    /// Observe the served key-0 state. N4: a served LOWER generation than
    /// persisted is refused (fixture F13 — both interactive clients and
    /// the runner's persisted view).
    pub fn observe_p0(&mut self, generation: u32, kid: Option<String>) -> Result<()> {
        if generation < self.p0_generation {
            return Err(Error::GenerationRegression);
        }
        if generation > self.p0_generation {
            self.p0_generation = generation;
            self.p0_kid = kid;
        } else if kid.is_some() {
            // Same generation, refined kid: the disjunct tracks the slot.
            self.p0_kid = kid;
        }
        Ok(())
    }

    /// Grow through a signed admission (never a removal — "never shrink
    /// the pinned view; never let a revocation authorize anything").
    pub fn add_member(&mut self, kid: String) {
        self.members.insert(kid);
    }

    /// Membership: a stanza's signer must sit inside the view (or be the
    /// holder's own key) for the recipient to accept the wrap — F12's
    /// refusal point.
    pub fn accepts(&self, kid: &str) -> bool {
        self.members.contains(kid) || self.p0_kid.as_deref() == Some(kid)
    }

    /// Merge a served view into this one (over-wrapping is the safe
    /// direction; stale members are denial-class, never a break).
    #[cfg(test)]
    fn merge(&mut self, other: &PinnedView) -> Result<()> {
        self.observe_p0(other.p0_generation, other.p0_kid.clone())?;
        for member in &other.members {
            self.members.insert(member.clone());
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn f13_generation_monotonicity_refuses_regression() {
        let mut view = PinnedView::new();
        view.observe_p0(3, Some("kid-3".into()))
            .expect("first observation");
        // A served LOWER generation is refused.
        assert!(matches!(
            view.observe_p0(2, Some("kid-2".into())),
            Err(Error::GenerationRegression)
        ));
        assert_eq!(view.p0_generation, 3);
        assert_eq!(view.p0_kid.as_deref(), Some("kid-3"));
        // Equal and higher generations refine.
        view.observe_p0(3, Some("kid-3b".into())).expect("equal");
        view.observe_p0(4, Some("kid-4".into())).expect("higher");
        assert_eq!(view.p0_generation, 4);
        assert_eq!(view.p0_kid.as_deref(), Some("kid-4"));
    }

    #[test]
    fn f12_membership_gates_stanza_signers() {
        let mut view = PinnedView::new();
        view.add_member("alice".into());
        view.observe_p0(1, Some("recovery".into())).expect("p0");
        assert!(view.accepts("alice"));
        assert!(view.accepts("recovery"));
        // A planted key outside the view: "unrecognized wrap", never a
        // silent decrypt.
        assert!(!view.accepts("attacker"));
    }

    #[test]
    fn views_never_shrink() {
        let mut view = PinnedView::new();
        view.add_member("alice".into());
        let mut served = PinnedView::new();
        served.add_member("bob".into());
        view.merge(&served).expect("merge");
        assert!(view.accepts("alice"), "merging never removes members");
        assert!(view.accepts("bob"));
    }
}
