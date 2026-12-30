// SPDX-License-Identifier: Apache-2.0
// Adapted for the HyperCLI Rust SDK.
//! Replay tracking and per-sender verification accounting.

use crate::private::{Error, LegRecord, Result};
use std::collections::HashMap;

/// The per-`\(epoch, sender)` record budget: hygiene, not a collision
/// bound (at 192-bit random nonces the collision term is `q²/2^193`).
/// Reaching it forces epoch rotation and bounds receiver replay state.
pub const RECORD_BUDGET: u64 = 1 << 20;

/// What the receiver rule says about one accepted record.
#[derive(Debug, PartialEq, Eq)]
pub enum Acceptance {
    /// A clean strictly-greater `idx`.
    Accepted,
    /// Accepted, but the sender's stream skipped positions below the
    /// record (surfaced as missing records — denial, never a silent gap).
    Gapped,
}

/// One failed verification, surfaced (never swallowed).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FailedVerification {
    /// The `(epoch, sender)` the record claimed.
    pub epoch: u32,
    /// The sender kid (base64url, as carried).
    pub sender: String,
    /// The record's `idx`.
    pub idx: u64,
}

/// Per-key state.
#[derive(Clone, Default, Debug)]
struct SenderState {
    high_water: Option<u64>,
    nonces: std::collections::HashSet<[u8; 24]>,
    failed: Vec<FailedVerification>,
}

/// The receiver state for one session.
#[derive(Clone, Default, Debug)]
pub struct ReceiverState {
    senders: HashMap<(u32, String), SenderState>,
    /// The session's current epoch (moves only on an explicit re-key).
    pub current_epoch: u32,
}

impl ReceiverState {
    /// A fresh receiver at `epoch` (a session starts at epoch 1).
    pub fn new(current_epoch: u32) -> Self {
        Self {
            senders: HashMap::new(),
            current_epoch,
        }
    }

    /// Commit an authenticated, validated record. Errors leave positions
    /// and nonces unchanged. Errors are the
    /// explicit states ([`Error::Replay`], [`Error::DuplicateNonce`],
    /// [`Error::Fenced`], [`Error::Budget`]); acceptance reports gaps.
    pub fn accept(&mut self, leg: &LegRecord) -> Result<Acceptance> {
        let nonce = leg.nonce()?;
        let key = (leg.epoch, leg.sender.clone());
        let previous = self.senders.get(&key);
        let high = previous.and_then(|state| state.high_water);
        if high.is_some_and(|idx| leg.idx < idx) {
            return Err(Error::Replay);
        }
        if previous.is_some_and(|state| state.nonces.contains(&nonce)) {
            return Err(Error::DuplicateNonce);
        }
        if high == Some(leg.idx) {
            return Err(Error::Replay);
        }
        if leg.idx >= RECORD_BUDGET {
            return Err(Error::Budget);
        }
        // The cross-epoch fence: an old-epoch record above that epoch's
        // own high-water, arriving after the epoch moved, is fenced —
        // surfaced as blocked, never silently accepted.
        if crate::private::bag::check_epoch(leg.epoch).is_err() || leg.epoch != self.current_epoch {
            return Err(Error::Fenced);
        }
        let gap = high.is_some_and(|idx| leg.idx > idx + 1);
        let state = self.senders.entry(key).or_default();
        state.nonces.insert(nonce);
        state.high_water = Some(leg.idx);
        Ok(if gap {
            Acceptance::Gapped
        } else {
            Acceptance::Accepted
        })
    }

    /// Record one failed tag verification (P8/F14): counted and surfaced
    /// per key, so a persistent stream is visible rather than swallowed.
    pub fn note_failed_verification(&mut self, leg: &LegRecord) {
        let state = self
            .senders
            .entry((leg.epoch, leg.sender.clone()))
            .or_default();
        state.failed.push(FailedVerification {
            epoch: leg.epoch,
            sender: leg.sender.clone(),
            idx: leg.idx,
        });
    }

    /// The failed-verification log for a key (empty = healthy).
    pub fn failed_verifications(&self, epoch: u32, sender: &str) -> &[FailedVerification] {
        self.senders
            .get(&(epoch, sender.to_string()))
            .map(|state| state.failed.as_slice())
            .unwrap_or(&[])
    }

    /// Move the epoch (an explicit re-key by a remaining holder;
    /// reconnects and replays never call this).
    pub fn rotate_epoch(&mut self, epoch: u32) {
        self.current_epoch = self.current_epoch.max(epoch);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::private::b64;

    fn leg(epoch: u32, idx: u64, nonce: [u8; 24]) -> LegRecord {
        LegRecord {
            v: 1,
            epoch,
            sender: b64::encode(&[1u8; 32]),
            idx,
            n: b64::encode(&nonce),
        }
    }

    #[test]
    fn refusals_do_not_consume_positions_or_nonces() {
        let mut state = ReceiverState::new(1);
        state.accept(&leg(1, 1, [1; 24])).unwrap();
        assert!(state.accept(&leg(1, 1, [2; 24])).is_err());
        state.accept(&leg(1, 2, [2; 24])).unwrap();
        assert!(state.accept(&leg(1, RECORD_BUDGET, [3; 24])).is_err());
        state.accept(&leg(1, 3, [3; 24])).unwrap();
        let next = leg(2, 0, [4; 24]);
        assert!(matches!(state.accept(&next), Err(Error::Fenced)));
        state.rotate_epoch(2);
        state.rotate_epoch(1);
        assert_eq!(state.current_epoch, 2);
        state.accept(&next).unwrap();
    }

    #[test]
    fn f11_strictly_greater_and_replay_rejected() {
        let mut state = ReceiverState::new(1);
        assert_eq!(
            state.accept(&leg(1, 1, [1; 24])).expect("first"),
            Acceptance::Accepted
        );
        assert_eq!(
            state.accept(&leg(1, 2, [2; 24])).expect("second"),
            Acceptance::Accepted
        );
        // Equal idx: replay.
        assert!(matches!(
            state.accept(&leg(1, 2, [3; 24])),
            Err(Error::Replay)
        ));
        // Lower idx: replay.
        assert!(matches!(
            state.accept(&leg(1, 1, [4; 24])),
            Err(Error::Replay)
        ));
    }

    #[test]
    fn f11_duplicate_nonce_rejected_outtright() {
        let mut state = ReceiverState::new(1);
        state.accept(&leg(1, 1, [1; 24])).expect("first");
        // A fresh idx with a reused nonce: rejected outright.
        assert!(matches!(
            state.accept(&leg(1, 2, [1; 24])),
            Err(Error::DuplicateNonce)
        ));
    }

    #[test]
    fn f11_gaps_surfaced() {
        let mut state = ReceiverState::new(1);
        state.accept(&leg(1, 1, [1; 24])).expect("first");
        assert_eq!(
            state.accept(&leg(1, 5, [2; 24])).expect("gap"),
            Acceptance::Gapped
        );
        assert_eq!(
            state.accept(&leg(1, 6, [3; 24])).expect("next"),
            Acceptance::Accepted
        );
    }

    #[test]
    fn f11_cross_epoch_fence_blocks_above_the_mark() {
        let mut state = ReceiverState::new(1);
        state.accept(&leg(1, 3, [1; 24])).expect("history");
        // The explicit re-key moves the epoch.
        state.rotate_epoch(2);
        // An old-epoch record continuing the old stream above its
        // high-water: fenced and surfaced as blocked.
        assert!(matches!(
            state.accept(&leg(1, 4, [2; 24])),
            Err(Error::Fenced)
        ));
        // An old-epoch record at/below the mark is historical replay
        // handling — rejected as ordinary replay, never accepted as new.
        assert!(matches!(
            state.accept(&leg(1, 3, [3; 24])),
            Err(Error::Replay)
        ));
        // The new epoch flows.
        assert_eq!(
            state.accept(&leg(2, 1, [4; 24])).expect("new epoch"),
            Acceptance::Accepted
        );
    }

    #[test]
    fn f11_budget_forces_rotation() {
        let mut state = ReceiverState::new(1);
        let last = RECORD_BUDGET - 1;
        state
            .senders
            .entry((1, b64::encode(&[1u8; 32])))
            .or_default()
            .high_water = Some(last);
        assert!(matches!(
            state.accept(&leg(1, RECORD_BUDGET, [9; 24])),
            Err(Error::Budget)
        ));
    }

    #[test]
    fn f14_failed_verification_monitoring_surfaces_a_stream() {
        let mut state = ReceiverState::new(1);
        let sender = b64::encode(&[1u8; 32]);
        let one = leg(1, 1, [1; 24]);
        let two = leg(1, 2, [2; 24]);
        state.note_failed_verification(&one);
        state.note_failed_verification(&two);
        let log = state.failed_verifications(1, &sender);
        assert_eq!(log.len(), 2, "a persistent stream is surfaced per key");
        assert_eq!(log[0].idx, 1);
        assert_eq!(log[1].idx, 2);
    }
}
