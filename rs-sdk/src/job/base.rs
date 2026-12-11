//! BaseJob lifecycle wrapper over [`crate::JobsClient`] (py
//! hypercli/job/base.py BaseJob): a managed GPU-job handle with the
//! state-polling, DNS-settle, and health-check readiness ladder. Transport
//! lives entirely on the supplied jobs client; this wrapper owns no
//! sockets, adds no supervision, and performs no restarts. The ComfyUI
//! specific live helpers (template loading, object_info, image upload)
//! are the explicit remainder of C17.

use std::time::Duration;

use serde_json::Value;

use crate::{HyperCliClient, HyperCliError, Job, JobsClient};

/// Default delay between a job reaching `running` and its first hostname
/// lookup: fresh hostnames cache NXDOMAIN for minutes, so the DNS settle
/// window is deliberate.
pub const DEFAULT_HOSTNAME_SETTLE_DELAY: Duration = Duration::from_secs(15);

/// Health-check probe budget.
const HEALTH_TIMEOUT: Duration = Duration::from_secs(5);

/// Base wrapper for managed GPU job with lifecycle helpers.
#[derive(Clone)]
pub struct BaseJob<'client> {
    client: &'client HyperCliClient,
    job: Job,
    /// The subclass health endpoint (default "/").
    health_endpoint: &'static str,
}

impl<'client> BaseJob<'client> {
    /// Wrap a live job handle.
    pub fn new(client: &'client HyperCliClient, job: Job) -> Self {
        Self {
            client,
            job,
            health_endpoint: "/",
        }
    }

    /// Wrap with a custom service health endpoint.
    pub fn with_health_endpoint(
        client: &'client HyperCliClient,
        job: Job,
        health_endpoint: &'static str,
    ) -> Self {
        Self {
            client,
            job,
            health_endpoint,
        }
    }

    /// Refresh the wrapped state from the API.
    pub fn refresh(&mut self) -> Result<(), HyperCliError> {
        self.job = self.jobs().get(&self.job.job_id)?;
        Ok(())
    }

    pub fn job_id(&self) -> &str {
        &self.job.job_id
    }

    pub fn hostname(&self) -> Option<&str> {
        self.job.hostname.as_deref()
    }

    pub fn state(&self) -> &str {
        &self.job.state
    }

    pub fn job(&self) -> &Job {
        &self.job
    }

    /// The job's plain HTTP base URL; only valid once the job is running.
    /// Derived from the current hostname each call - refresh() cannot
    /// invalidate a stale memoization, so no cache exists.
    pub fn base_url(&self) -> Option<String> {
        self.job
            .hostname
            .as_deref()
            .filter(|hostname| !hostname.is_empty())
            .map(|hostname| format!("http://{hostname}"))
    }

    fn jobs(&self) -> JobsClient<'client> {
        self.client.jobs()
    }

    /// The jobs surface handle, shared with wrappers like GradioJob.
    pub(crate) fn jobs_handle(&self) -> JobsClient<'client> {
        self.client.jobs()
    }

    /// The parent platform credential, shared with wrappers.
    pub(crate) fn platform_key(&self) -> &secrecy::SecretString {
        &self.client.api_key
    }

    /// Wait for the job to reach the `running` state through API polling.
    /// Callers must not touch the hostname before this returns true: an
    /// early lookup can cache a transient NXDOMAIN.
    pub fn wait_for_running(
        &mut self,
        timeout: Duration,
        poll_interval: Duration,
    ) -> Result<bool, HyperCliError> {
        let deadline = std::time::Instant::now() + timeout;
        loop {
            self.refresh()?;
            if self.job.state == "running"
                && self
                    .job
                    .hostname
                    .as_deref()
                    .is_some_and(|hostname| !hostname.is_empty())
            {
                return Ok(true);
            }
            if matches!(
                self.job.state.as_str(),
                "failed" | "cancelled" | "completed" | "terminated"
            ) {
                return Ok(false);
            }
            if std::time::Instant::now() >= deadline {
                return Ok(false);
            }
            std::thread::sleep(poll_interval);
        }
    }

    /// One health probe against the service endpoint. Only meaningful once
    /// `wait_for_running` confirmed the job state.
    pub fn check_health(&self) -> Result<bool, HyperCliError> {
        use secrecy::ExposeSecret;
        let Some(base_url) = self.base_url() else {
            return Ok(false);
        };
        if self.job.state != "running" {
            return Ok(false);
        }
        let endpoint = format!("{base_url}{}", self.health_endpoint);
        // Short-budget probe so a dead service never stalls the caller; this
        // endpoint is the job's own HTTP port, not the platform API.
        let probe = reqwest::blocking::Client::builder()
            .timeout(HEALTH_TIMEOUT)
            .build()
            .map_err(|error| HyperCliError::Transport(error.to_string()))?;
        // Connection failures read as an unhealthy probe (py catch-all
        // `except Exception: return False`), never a caller-facing error.
        let response = match probe
            .get(&endpoint)
            .bearer_auth(self.client.api_key.expose_secret())
            .send()
        {
            Ok(response) => response,
            Err(_) => return Ok(false),
        };
        Ok(response.status().as_u16() == 200)
    }

    /// Wait for an already-running job to respond to health checks. Use
    /// when reattaching: the hostname was resolved before, so no DNS-settle
    /// window is needed.
    pub fn wait_existing(&mut self, timeout: Duration) -> Result<bool, HyperCliError> {
        self.refresh()?;
        if self.job.state != "running"
            || self
                .job
                .hostname
                .as_deref()
                .is_none_or(str::is_empty)
        {
            return Ok(false);
        }
        let deadline = std::time::Instant::now() + timeout;
        loop {
            if self.check_health()? {
                return Ok(true);
            }
            if std::time::Instant::now() >= deadline {
                return Ok(false);
            }
            std::thread::sleep(Duration::from_secs(2));
        }
    }

    /// Wait for a newly launched job to be ready: API polling to running,
    /// DNS settle, then health checks. The settle window prevents the
    /// NXDOMAIN caching that breaking hostname lookups causes on fresh
    /// launches.
    pub fn wait_ready(
        &mut self,
        timeout: Duration,
        poll_interval: Duration,
        dns_delay: Option<Duration>,
    ) -> Result<bool, HyperCliError> {
        let started = std::time::Instant::now();
        let deadline = started + timeout;
        self.refresh()?;
        if matches!(
            self.job.state.as_str(),
            "failed" | "cancelled" | "completed" | "terminated"
        ) {
            return Ok(false);
        }
        let has_hostname = self
            .job
            .hostname
            .as_deref()
            .is_some_and(|hostname| !hostname.is_empty());
        if (self.job.state != "running" || !has_hostname)
            && !self.wait_for_running(deadline.saturating_duration_since(started), poll_interval)?
        {
            return Ok(false);
        }
        let dns_delay = dns_delay.unwrap_or(DEFAULT_HOSTNAME_SETTLE_DELAY);
        if !dns_delay.is_zero() {
            std::thread::sleep(dns_delay);
        }
        loop {
            if self.check_health()? {
                return Ok(true);
            }
            std::thread::sleep(Duration::from_secs(2));
            if std::time::Instant::now() >= deadline {
                return Ok(false);
            }
        }
    }

    /// Cancel (shutdown) the wrapped job.
    pub fn shutdown(&mut self) -> Result<Value, HyperCliError> {
        let result = self.jobs().cancel(&self.job.job_id)?;
        Ok(result)
    }

    /// Extend the job runtime; refreshes the wrapped record.
    pub fn extend(&mut self, runtime: u64) -> Result<(), HyperCliError> {
        self.job = self.jobs().extend(&self.job.job_id, runtime)?;
        Ok(())
    }

    /// Create a job and wrap it (py BaseJob.create). The caller picks the
    /// image and GPU type: this crate does not choose runtime images.
    pub fn create(
        client: &'client HyperCliClient,
        options: &crate::CreateJobOptions,
    ) -> Result<Self, HyperCliError> {
        let job = client.jobs().create(options)?;
        Ok(Self::new(client, job))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ClientConfig;
    use mockito::Server;
    use secrecy::SecretString;
    use serde_json::json;
    use url::Url;

    fn client(server: &Server) -> HyperCliClient {
        HyperCliClient::new_with_product_api_base(
            ClientConfig {
                api_base: Url::parse("https://unused.example/agents").unwrap(),
                api_key: SecretString::from("secret"),
                trace_file: None,
                timeout: None,
            },
            Url::parse(&server.url()).unwrap(),
        )
        .unwrap()
    }

    fn job_payload(state: &str, hostname: Option<&str>) -> serde_json::Value {
        json!({
            "job_id": "1234-5678",
            "job_key": "key-1",
            "state": state,
            "gpu_type": "l40s",
            "gpu_count": 1,
            "region": "us",
            "price_per_hour": 1.25,
            "price_per_second": 0.0,
            "docker_image": "hypercli/comfy:test",
            "runtime": 3600,
            "elapsed": 60,
            "time_left": 3540,
            "interruptible": true,
            "cold_boot": false,
            "hostname": hostname,
        })
    }

    fn job_record(state: &str, hostname: Option<&str>) -> Job {
        Job::from_value(&job_payload(state, hostname)).unwrap()
    }

    #[test]
    fn wraps_the_lifecycle_over_the_jobs_surface() {
        let mut server = Server::new();
        let detail = server
            .mock("GET", "/api/jobs/1234-5678")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                job_payload("running", Some("job.test.local"))
                    .to_string(),
            )
            .expect(1)
            .create();
        let client_ref = client(&server);
        let client_ref = &client_ref;
        let mut wrapped = BaseJob::new(client_ref, job_record("pending", None));
        assert_eq!(wrapped.job_id(), "1234-5678");
        assert!(wrapped.hostname().is_none());
        wrapped.refresh().unwrap();
        assert_eq!(wrapped.state(), "running");
        assert_eq!(wrapped.hostname(), Some("job.test.local"));
        assert_eq!(wrapped.base_url().as_deref(), Some("http://job.test.local"));
        detail.assert();
    }

    #[test]
    fn wait_for_running_stops_on_terminal_state() {
        let mut server = Server::new();
        let detail = server
            .mock("GET", "/api/jobs/1234-5678")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(job_payload("failed", None).to_string())
            .expect(1)
            .create();
        let client_ref = client(&server);
        let client_ref = &client_ref;
        let mut wrapped = BaseJob::new(client_ref, job_record("pending", None));
        let started = std::time::Instant::now();
        let running = wrapped
            .wait_for_running(Duration::from_secs(5), Duration::from_millis(10))
            .unwrap();
        assert!(!running);
        assert!(
            started.elapsed() < Duration::from_secs(3),
            "terminal states stop immediately"
        );
        detail.assert();
    }

    #[test]
    fn wait_ready_ends_on_health_success_or_timeout_false() {
        // Terminal-before-ready short-circuits, mirroring the py flow.
        let mut server = Server::new();
        let detail = server
            .mock("GET", "/api/jobs/1234-5678")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(job_payload("failed", None).to_string())
            .expect(1)
            .create();
        let client_ref = client(&server);
        let client_ref = &client_ref;
        let mut wrapped = BaseJob::new(client_ref, job_record("pending", None));
        assert!(
            !wrapped
                .wait_ready(Duration::from_secs(5), Duration::from_millis(10), None)
                .unwrap()
        );
        detail.assert();
    }

    #[test]
    fn health_probe_fails_closed_off_running_state() {
        let server = Server::new();
        let client_ref = client(&server);
        let client_ref = &client_ref;
        let wrapped = BaseJob::new(client_ref, job_record("pending", None));
        assert!(!wrapped.check_health().unwrap(), "not running: no probe");
        let server2 = Server::new();
        let client2 = client(&server2);
        let client2 = &client2;
        let wrapped = BaseJob::new(
            client2,
            job_record("running", Some("127.0.0.1:1")),
        );
        // A dead endpoint with a 5s budget immediately fails false; the port
        // refuses the connection instead of timing out.
        assert!(!wrapped.check_health().unwrap());
    }
}
