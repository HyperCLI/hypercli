//! GPU helper semantics tests mirroring ts gpu.test.ts cases for the
//! artifact-excluded surface (recipe/argv/command, nvidia-smi parsing,
//! vLLM metric parsing, nvtop graphing, history sampling).

use hypercli_sdk::{
    build_nvtop_graph, gpu_metric_history, parse_vllm_metrics, vllm_argv, vllm_command,
    vllm_recipe, NvidiaSmi, VllmRecipeOptions, DEFAULT_VLLM_IMAGE, NVIDIA_SMI_ARGV,
};

#[test]
fn exact_smi_argv_and_csv_parse_with_raw_retained() {
    let raw = "0, \"NVIDIA L40S, rev \"\"A\"\"\", 55, 42, 17, 46068, 1024, 45044, 120.5\r\n";
    let parsed = NvidiaSmi::parse(raw).unwrap();
    assert_eq!(parsed.raw, raw);
    assert_eq!(
        NVIDIA_SMI_ARGV,
        [
            "nvidia-smi",
            "--query-gpu=index,name,temperature.gpu,utilization.gpu,utilization.memory,memory.total,memory.used,memory.free,power.draw",
            "--format=csv,noheader,nounits",
        ]
    );
    assert_eq!(parsed.rows.len(), 1);
    let row = &parsed.rows[0];
    assert_eq!(row.index, 0);
    assert_eq!(row.name, "NVIDIA L40S, rev \"A\"");
    assert_eq!(row.temperature, 55.0);
    assert_eq!(row.utilization, 42.0);
    assert_eq!(row.memory_utilization, 17.0);
    assert_eq!(row.memory_total, 46068.0);
    assert_eq!(row.memory_used, 1024.0);
    assert_eq!(row.memory_free, 45044.0);
    assert_eq!(row.power_draw, 120.5);
}

#[test]
fn malformed_smi_values_error_instead_of_zero_fill() {
    let missing = NvidiaSmi::parse("0, L40S, 55, , 17, 4096, 1024, 3072, 120\n");
    assert!(format!("{missing:?}").contains("utilization is missing"));
    let short_row = NvidiaSmi::parse("0, L40S, 55, 42, 17, 4096, 1024, 3072\n");
    assert!(format!("{short_row:?}").contains("exactly 9 fields"));
    let unterminated = NvidiaSmi::parse("0, \"unterminated, 55, 42, 17, 4096, 1024, 3072, 120\n");
    assert!(format!("{unterminated:?}").contains("unterminated quote"));
    let after_quote = NvidiaSmi::parse("0, \"closed\"x, 55, 42, 17, 4096, 1024, 3072, 120\n");
    assert!(format!("{after_quote:?}").contains("content after a closing quote"));
}

fn owned_args(values: &[&str]) -> Vec<String> {
    values.iter().map(|value| String::from(*value)).collect()
}

#[test]
fn constructs_exact_argv_and_posix_safe_commands() {
    let args = owned_args(&["--note", "a'b", "--empty", ""]);
    let options = VllmRecipeOptions {
        model: Some("org/model;$(touch /tmp/nope)"),
        image: Some("registry.example/vllm:test"),
        served_name: Some("served name"),
        port: Some(9000),
        gpu_type: Some("h200"),
        gpu_count: Some(2),
        region: Some("br"),
        runtime_seconds: Some(7200),
        runtime: None,
        interruptible: Some(false),
        args: Some(&args),
        steps: None,
    };
    let argv = vllm_argv(&options).unwrap();
    assert_eq!(
        argv,
        vec![
            "vllm",
            "serve",
            "org/model;$(touch /tmp/nope)",
            "--host",
            "0.0.0.0",
            "--port",
            "9000",
            "--served-model-name",
            "served name",
            "--tensor-parallel-size",
            "2",
            "--note",
            "a'b",
            "--empty",
            "",
        ]
    );
    assert_eq!(
        vllm_command(&options).unwrap(),
        "vllm serve 'org/model;$(touch /tmp/nope)' --host 0.0.0.0 --port 9000 \
         --served-model-name 'served name' --tensor-parallel-size 2 --note 'a'\"'\"'b' --empty ''"
    );
    let recipe = vllm_recipe(&options).unwrap();
    assert_eq!(recipe.image, "registry.example/vllm:test");
    assert_eq!(recipe.served_name, "served name");
    assert_eq!(recipe.port, 9000);
    assert_eq!(recipe.gpu_type, "h200");
    assert_eq!(recipe.gpu_count, 2);
    assert_eq!(recipe.region, "br");
    assert_eq!(recipe.runtime_seconds, 7200);
    assert!(!recipe.interruptible);

    let defaults = vllm_recipe(&VllmRecipeOptions {
        model: Some("org/default"),
        ..Default::default()
    })
    .unwrap();
    assert_eq!(defaults.image, DEFAULT_VLLM_IMAGE);
    assert_eq!(defaults.served_name, "org/default");
    assert_eq!(defaults.port, 8000);
    assert_eq!(defaults.gpu_type, "l40s");
    assert_eq!(defaults.gpu_count, 1);
    assert_eq!(defaults.region, "");
    assert_eq!(defaults.runtime_seconds, 3600);
    assert!(defaults.interruptible);

    let a_runtime = vllm_recipe(&VllmRecipeOptions {
        model: Some("org/default"),
        runtime: Some(60),
        ..Default::default()
    })
    .unwrap();
    assert_eq!(a_runtime.runtime_seconds, 60);
    let mismatched = vllm_recipe(&VllmRecipeOptions {
        model: Some("org/default"),
        runtime: Some(60),
        runtime_seconds: Some(61),
        ..Default::default()
    });
    assert!(format!("{mismatched:?}").contains("must match"));
}

const RAW_METRICS: &str = r#"
vllm:num_requests_running{engine="0",model_name="glm-53"} 2
vllm:num_requests_waiting{engine="0",model_name="glm-53"} 0
vllm:kv_cache_usage_perc{engine="0",model_name="glm-53"} 0.0152698
vllm:prompt_tokens_total{engine="0",model_name="glm-53"} 207883661
vllm:generation_tokens_total{engine="0",model_name="glm-53"} 940394
vllm:request_success_total{engine="0",finished_reason="stop",model_name="glm-53"} 1531
vllm:num_requests_running{engine="0",model_name="other"} 99
"#;

#[test]
fn parses_exact_metrics_and_preserves_absence() {
    let stats = parse_vllm_metrics(RAW_METRICS, "glm-53").unwrap();
    assert_eq!(stats.model, "glm-53");
    assert_eq!(stats.running, Some(2));
    assert_eq!(stats.waiting, Some(0));
    let kv = stats.kv_cache_usage_percent.unwrap();
    assert!((kv - 1.52698).abs() < 1e-5);
    assert_eq!(stats.prompt_tokens, Some(207_883_661));
    assert_eq!(stats.generation_tokens, Some(940_394));
    assert_eq!(stats.successful_requests, Some(1531));

    let absent = parse_vllm_metrics(
        "vllm:num_requests_running{engine=\"0\",model_name=\"glm-53\"} 0\n\
         vllm:num_requests_running_created{engine=\"0\",model_name=\"glm-53\"} 99\n\
         vllm:prompt_tokens_by_source_total{engine=\"0\",model_name=\"glm-53\",source=\"local_compute\"} 50\n\
         vllm:request_success_total{engine=\"0\",finished_reason=\"stop\",model_name=\"other\"} 500\n",
        "glm-53",
    )
    .unwrap();
    assert_eq!(absent.model, "glm-53");
    assert_eq!(absent.running, Some(0));
    assert_eq!(absent.waiting, None);
    assert_eq!(absent.prompt_tokens, None);
    assert_eq!(absent.successful_requests, None);
}

#[test]
fn missing_and_conflicting_metrics_fail_or_stay_absent() {
    assert!(parse_vllm_metrics(RAW_METRICS, "  ").is_err());
    let conflicts = "vllm:num_requests_running{engine=\"0\",model_name=\"m\"} 1\n\
                     vllm:num_requests_running{engine=\"1\",model_name=\"m\"} 2\n";
    let error = parse_vllm_metrics(conflicts, "m");
    assert!(format!("{error:?}").contains("multiple different values"));
}

#[derive(Clone)]
struct GpuMetricFixture {
    index: i64,
    name: &'static str,
    utilization: f64,
    memory_used: f64,
    memory_total: f64,
    power_draw: f64,
}

impl GpuMetricFixture {
    fn sample(&self) -> hypercli_sdk::GpuMetrics {
        hypercli_sdk::GpuMetrics {
            index: self.index,
            name: self.name.to_owned(),
            utilization: self.utilization,
            memory_used: self.memory_used,
            memory_total: self.memory_total,
            power_draw: self.power_draw,
        }
    }
}

fn gpu_metric(index: i64) -> GpuMetricFixture {
    GpuMetricFixture {
        index,
        name: "NVIDIA L40S",
        utilization: 40.0,
        memory_used: 1024.0,
        memory_total: 4096.0,
        power_draw: 120.0,
    }
}

#[test]
fn sorts_samples_groups_by_gpu_and_never_interpolates() {
    let at = "2026-12-11T00:00:00Z";
    let later = "2026-12-11T00:00:10Z";
    let latest = "2026-12-11T00:00:20Z";
    let mut zero_memory = gpu_metric(0);
    zero_memory.memory_total = 0.0;
    let mut later_gpu0 = zero_memory.clone();
    later_gpu0.utilization = 10.0;
    let mut series_1 = gpu_metric(1);
    series_1.name = "H200";
    let mut series_1_later = series_1.clone();
    series_1_later.utilization = 70.0;
    let mut series_1_latest = series_1.clone();
    series_1_latest.utilization = 80.0;
    let samples = vec![
        hypercli_sdk::GpuMetricSample {
            at: later.to_owned(),
            gpus: vec![gpu_metric(0).sample(), series_1_later.sample()],
        },
        hypercli_sdk::GpuMetricSample {
            at: at.to_owned(),
            gpus: vec![later_gpu0.sample()],
        },
        hypercli_sdk::GpuMetricSample {
            at: latest.to_owned(),
            gpus: vec![series_1_latest.sample()],
        },
    ];
    let graph = build_nvtop_graph(&samples).unwrap();
    assert_eq!(
        graph
            .gpus
            .iter()
            .map(|series| series.index)
            .collect::<Vec<_>>(),
        vec![0, 1]
    );
    assert_eq!(graph.gpus[0].points.len(), 2);
    assert_eq!(graph.gpus[0].points[0].at, at);
    assert_eq!(
        graph.gpus[0].points[0].memory_percent, None,
        "no total observed"
    );
    assert_eq!(graph.gpus[0].points[1].at, later);
    assert!((graph.gpus[0].points[1].memory_percent.unwrap() - 25.0).abs() < 1e-9);
    assert_eq!(graph.gpus[1].points.len(), 2);
    assert_eq!(graph.gpus[1].points[0].utilization, 70.0);
    assert_eq!(graph.gpus[1].points[1].utilization, 80.0);
    assert!(
        !graph.gpus[1].points.iter().any(|point| point.at == at),
        "missing samples are never interpolated"
    );

    let mzero = vec![hypercli_sdk::GpuMetricSample {
        at: at.to_owned(),
        gpus: vec![zero_memory.sample()],
    }];
    let history = gpu_metric_history(&mzero).unwrap();
    assert_eq!(history.len(), 1);
    assert!(
        history[0].gpus.is_empty(),
        "no derivable percentage, no row"
    );
    let empty_graph = build_nvtop_graph(&[]).unwrap();
    assert!(empty_graph.gpus.is_empty());
}

#[test]
fn invalid_timestamps_and_nonfinite_rows_fail() {
    let bad = vec![hypercli_sdk::GpuMetricSample {
        at: "not-a-date".to_owned(),
        gpus: vec![gpu_metric(0).sample()],
    }];
    let error = build_nvtop_graph(&bad);
    assert!(format!("{error:?}").contains("RFC 3339"));

    let non_finite = vec![hypercli_sdk::GpuMetricSample {
        at: "2026-12-11T00:00:00Z".to_owned(),
        gpus: vec![hypercli_sdk::GpuMetrics {
            index: 0,
            name: "broken".to_owned(),
            utilization: f64::NAN,
            memory_used: 1.0,
            memory_total: 2.0,
            power_draw: 3.0,
        }],
    }];
    let error = build_nvtop_graph(&non_finite);
    assert!(format!("{error:?}").contains("must be finite"));
}
