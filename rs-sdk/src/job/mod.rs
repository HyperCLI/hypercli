//! Managed GPU job wrappers over [`crate::JobsClient`]: the lifecycle base
//! (py hypercli/job/base.py BaseJob), the Gradio service wrapper
//! (py hypercli/job/gradio.py), and the ComfyUI-specific live helpers as
//! the explicit remainder of that port.

mod base;
mod gradio;

pub use base::{BaseJob, DEFAULT_HOSTNAME_SETTLE_DELAY};
pub use gradio::{GradioJob, GRADIO_DEFAULT_GPU_TYPE, GRADIO_PORT};
