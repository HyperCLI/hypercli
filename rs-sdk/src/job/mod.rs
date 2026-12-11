//! Managed GPU job wrappers over [`crate::JobsClient`]. Currently the
//! lifecycle base (py hypercli/job/base.py BaseJob); the ComfyUI-specific
//! live helpers are the explicit remainder of that port.

mod base;

pub use base::{BaseJob, DEFAULT_HOSTNAME_SETTLE_DELAY};
