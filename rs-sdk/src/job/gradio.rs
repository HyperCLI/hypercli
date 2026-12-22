//! Gradio job wrapper (py hypercli/job/gradio.py GradioJob): the
//! service-connection surface for GPU workloads exposing a Gradio API -
//! load-balancer HTTPS vs direct-port base URLs, job-scoped bearer tokens,
//! and create_for_service with the lb port mapping. The `gradio_client`
//! connect() step stays with the consumer: this module provides the URL and
//! credential header a consumer needs, and no more.

use std::collections::BTreeMap;

use crate::job::base::BaseJob;
use crate::{HyperCliClient, HyperCliError, Job, JobsClient};

/// Gradio default GPU type (py DEFAULT_GPU_TYPE).
pub const GRADIO_DEFAULT_GPU_TYPE: &str = "l4";
/// Direct Gradio service port (py GRADIO_PORT).
pub const GRADIO_PORT: u16 = 7860;

/// A Gradio-backed managed job with credentialed service access.
pub struct GradioJob<'client> {
    base: BaseJob<'client>,
    use_lb: bool,
    use_auth: bool,
    job_token: Option<String>,
}

impl<'client> GradioJob<'client> {
    /// Wrap a live job. `use_lb` selects the HTTPS load-balancer URL over
    /// the direct service port; `use_auth` enables job-token auth on HTTPS.
    pub fn new(client: &'client HyperCliClient, job: Job, use_lb: bool, use_auth: bool) -> Self {
        Self {
            base: BaseJob::new(client, job),
            use_lb,
            use_auth,
            job_token: None,
        }
    }

    pub fn job_id(&self) -> &str {
        self.base.job_id()
    }

    pub fn state(&self) -> &str {
        self.base.state()
    }

    pub fn hostname(&self) -> Option<&str> {
        self.base.hostname()
    }

    pub fn use_lb(&self) -> bool {
        self.use_lb
    }

    /// Toggle the load-balancer URL scheme.
    pub fn set_use_lb(&mut self, value: bool) {
        self.use_lb = value;
    }

    /// The Gradio base URL: HTTPS on the load balancer when enabled, the
    /// direct HTTP service port otherwise.
    pub fn base_url(&self) -> Option<String> {
        let hostname = self.base.hostname()?.to_owned();
        Some(if self.use_lb {
            format!("https://{hostname}")
        } else {
            format!("http://{hostname}:{GRADIO_PORT}")
        })
    }

    fn jobs(&self) -> JobsClient<'client> {
        // BaseJob remembers its client reference; reach the jobs surface
        // through the stored handle.
        self.base.jobs_handle()
    }

    /// Resolve the job-scoped bearer token (memoized) for Gradio API auth.
    pub fn job_token(&mut self) -> Result<String, HyperCliError> {
        if self.job_token.is_none() {
            self.job_token = Some(self.jobs().token(self.base.job_id())?);
        }
        Ok(self.job_token.clone().unwrap_or_default())
    }

    /// The HTTPS load balancer's job bearer. Omit Authorization for `None`.
    pub fn auth_header(&mut self) -> Result<Option<String>, HyperCliError> {
        if self.use_lb && self.use_auth {
            Ok(Some(format!("Bearer {}", self.job_token()?)))
        } else {
            Ok(None)
        }
    }

    /// Create a Gradio service job with the lb port mapping (py
    /// create_for_service). The caller picks the image: this crate does
    /// not choose runtime images.
    pub fn create_for_service(
        client: &'client HyperCliClient,
        image: &str,
        gpu_type: Option<&str>,
        gpu_count: u32,
        runtime: Option<u64>,
        lb: Option<u16>,
        auth: bool,
    ) -> Result<Self, HyperCliError> {
        let mut ports = BTreeMap::new();
        match lb {
            Some(port) => {
                ports.insert("lb".to_owned(), port);
            }
            None => {
                ports.insert(GRADIO_PORT.to_string(), GRADIO_PORT);
            }
        }
        let mut options = crate::CreateJobOptions::new(image);
        options.gpu_type = gpu_type.unwrap_or(GRADIO_DEFAULT_GPU_TYPE).to_owned();
        options.gpu_count = gpu_count;
        options.runtime = runtime;
        options.ports = Some(ports);
        options.auth = auth;
        let job = client.jobs().create(&options)?;
        Ok(Self::new(client, job, lb.is_some(), auth))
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

    fn job_record(hostname: Option<&str>) -> Job {
        Job::from_value(&json!({
            "job_id": "1234-5678",
            "state": "running",
            "gpu_type": "l4",
            "gpu_count": 1,
            "region": "us",
            "price_per_hour": 1.25,
            "price_per_second": 0.0,
            "docker_image": "whisperx-gradio:test",
            "runtime": 3600,
            "elapsed": 60,
            "time_left": 3540,
            "interruptible": true,
            "cold_boot": false,
            "hostname": hostname,
        }))
        .unwrap()
    }

    #[test]
    fn base_url_and_credentials_follow_the_lb_and_auth_switches() {
        let mut server = Server::new();
        let token_mock = server
            .mock("POST", "/api/jobs/1234-5678/token")
            .match_header("authorization", "Bearer secret")
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                json!({
                    "job_id": "1234-5678", "hostname": "gradio.test.local",
                    "token": "job-token-1", "expires_at": "2030-01-02T03:04:05+00:00"
                })
                .to_string(),
            )
            .expect(1)
            .create();
        let root = client(&server);
        let root_ref = &root;
        let mut job = GradioJob::new(root_ref, job_record(Some("gradio.test.local")), false, true);
        // Direct port URL.
        assert_eq!(job.auth_header().unwrap(), None);
        assert_eq!(
            job.base_url().as_deref(),
            Some("http://gradio.test.local:7860")
        );
        // lb mode switches to HTTPS.
        job.set_use_lb(true);
        assert_eq!(job.base_url().as_deref(), Some("https://gradio.test.local"));
        // Auth-enabled headers carry the job token once, memoized.
        for _ in 0..2 {
            assert_eq!(
                job.auth_header().unwrap().as_deref(),
                Some("Bearer job-token-1")
            );
        }
        job.set_use_lb(false);
        assert_eq!(job.auth_header().unwrap(), None);
        let mut public =
            GradioJob::new(root_ref, job_record(Some("gradio.test.local")), true, false);
        assert_eq!(public.auth_header().unwrap(), None);
        token_mock.assert();
        // No hostname -> no base URL.
        let mut unhosted = GradioJob::new(root_ref, job_record(None), false, false);
        assert!(unhosted.base_url().is_none());
        assert_eq!(unhosted.auth_header().unwrap(), None);
    }

    #[test]
    fn create_for_service_builds_the_lb_port_mapping() {
        let mut server = Server::new();
        let create = server
            .mock("POST", "/api/jobs")
            .match_body(mockito::Matcher::PartialJson(json!({
                "docker_image": "ghcr.io/example/whisperx-gradio:latest",
                "gpu_type": "l4",
                "gpu_count": 1,
                "ports": {"lb": 7860},
                "auth": true,
                "runtime": 7200,
            })))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                json!({
                    "job_id": "1234-5678", "state": "running",
                    "gpu_type": "l4", "gpu_count": 1, "region": "us",
                    "price_per_hour": 1.25, "price_per_second": 0.0,
                    "docker_image": "ghcr.io/example/whisperx-gradio:latest",
                    "runtime": 7200, "elapsed": 0, "time_left": 7200,
                    "interruptible": false, "cold_boot": true,
                    "hostname": "gradio.test.local",
                })
                .to_string(),
            )
            .expect(1)
            .create();
        let root = client(&server);
        let root_ref = &root;
        let job = GradioJob::create_for_service(
            root_ref,
            "ghcr.io/example/whisperx-gradio:latest",
            None,
            1,
            Some(7200),
            Some(GRADIO_PORT),
            true,
        )
        .unwrap();
        assert!(job.use_lb());
        assert_eq!(job.base_url().as_deref(), Some("https://gradio.test.local"));
        create.assert();

        // Direct mapping whenever lb is absent (py ports[str(PORT)] = PORT).
        let mut direct_server = Server::new();
        let direct = direct_server
            .mock("POST", "/api/jobs")
            .match_body(mockito::Matcher::PartialJson(json!({
                "gpu_type": "l40s",
                "ports": {"7860": 7860},
            })))
            .with_status(200)
            .with_header("content-type", "application/json")
            .with_body(
                json!({
                    "job_id": "1234-5678", "state": "running",
                    "gpu_type": "l40s", "gpu_count": 1, "region": "us",
                    "price_per_hour": 1.25, "price_per_second": 0.0,
                    "docker_image": "image", "runtime": 3600, "elapsed": 0, "time_left": 3600,
                    "interruptible": false, "cold_boot": true, "hostname": "h",
                })
                .to_string(),
            )
            .expect(1)
            .create();
        let direct_root = client(&direct_server);
        let direct_ref = &direct_root;
        let job =
            GradioJob::create_for_service(direct_ref, "image", Some("l40s"), 1, None, None, false)
                .unwrap();
        assert!(!job.use_lb());
        assert_eq!(job.base_url().as_deref(), Some("http://h:7860"));
        direct.assert();
    }
}
