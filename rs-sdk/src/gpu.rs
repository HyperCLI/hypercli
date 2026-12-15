//! GPU helper surface (ts job/gpu.ts), excluding the artifact factories the
//! parity ruling excludes. These are pure construction/validation functions
//! over GPU job shapes: the vLLM serving recipe and its exact argv, the
//! nvidia-smi CSV parser, per-GPU metric graphing, and vLLM Prometheus
//! metric parsing. No transport lives here.

use serde_json::Value;

use crate::HyperCliError;

/// Default vLLM serving image (ts `DEFAULT_VLLM_IMAGE`).
pub const DEFAULT_VLLM_IMAGE: &str = "vllm/vllm-openai:v0.35.0";

/// The exact nvidia-smi query the parser below expects.
pub const NVIDIA_SMI_ARGV: [&str; 3] = [
    "nvidia-smi",
    "--query-gpu=index,name,temperature.gpu,utilization.gpu,utilization.memory,memory.total,memory.used,memory.free,power.draw",
    "--format=csv,noheader,nounits",
];

/// One GPU row observed by nvidia-smi.
#[derive(Clone, Debug, PartialEq)]
pub struct NvidiaSmiRow {
    pub index: i64,
    pub name: String,
    pub temperature: f64,
    pub utilization: f64,
    /// nvidia-smi utilization.memory, distinct from used/total memory percent.
    pub memory_utilization: f64,
    pub memory_total: f64,
    pub memory_used: f64,
    pub memory_free: f64,
    pub power_draw: f64,
}

/// Parsed nvidia-smi CSV output from the exact query in
/// [`NVIDIA_SMI_ARGV`]: raw text retained alongside its typed rows.
#[derive(Clone, Debug, PartialEq)]
pub struct NvidiaSmi {
    pub raw: String,
    pub rows: Vec<NvidiaSmiRow>,
}

fn gpu_invalid(detail: String) -> HyperCliError {
    HyperCliError::InvalidResponse(detail)
}

/// A credential-free vLLM serving recipe.
#[derive(Clone, Debug, PartialEq)]
pub struct VllmRecipe {
    pub image: String,
    pub model: String,
    pub served_name: String,
    pub port: u32,
    pub gpu_type: String,
    pub gpu_count: u32,
    pub region: String,
    pub runtime_seconds: u64,
    pub interruptible: bool,
    pub args: Vec<String>,
    pub steps: Vec<Value>,
}

/// Options accepted by [`vllm_recipe`]; the model is the only required
/// field, everything else carries the documented defaults.
#[derive(Clone, Debug, Default)]
pub struct VllmRecipeOptions<'options> {
    pub model: Option<&'options str>,
    pub image: Option<&'options str>,
    pub served_name: Option<&'options str>,
    pub port: Option<u32>,
    pub gpu_type: Option<&'options str>,
    pub gpu_count: Option<u32>,
    pub region: Option<&'options str>,
    pub runtime_seconds: Option<u64>,
    /// Existing create spelling for `runtime_seconds`.
    pub runtime: Option<u64>,
    pub interruptible: Option<bool>,
    pub args: Option<&'options [String]>,
    pub steps: Option<Vec<Value>>,
}

fn nonblank<'value>(
    value: Option<&'value str>,
    fallback: Option<&'value str>,
    field: &str,
) -> Result<String, HyperCliError> {
    let result = value.or(fallback);
    match result {
        Some(text) if !text.trim().is_empty() => Ok(text.to_owned()),
        _ => Err(gpu_invalid(format!("{field} must be a nonblank string"))),
    }
}

fn positive_integer_u32(
    value: Option<u32>,
    fallback: u32,
    field: &str,
    maximum: Option<u32>,
) -> Result<u32, HyperCliError> {
    let result = value.unwrap_or(fallback);
    if result == 0 || maximum.is_some_and(|max| result > max) {
        let bounds = match maximum {
            Some(max) => format!(" through {max}"),
            None => String::new(),
        };
        return Err(gpu_invalid(format!(
            "{field} must be an integer from 1{bounds}"
        )));
    }
    Ok(result)
}

fn default_vllm_steps() -> Vec<Value> {
    vec![
        serde_json::json!({"type": "hypercli.job-launch", "title": "Launch the GPU job"}),
        serde_json::json!({"type": "hypercli.vllm-recipe", "title": "Serve the model with vLLM"}),
        serde_json::json!({"type": "hypercli.job-status", "title": "Inspect captured job metrics"}),
    ]
}

impl NvidiaSmi {
    /// Parse the exact nvidia-smi CSV output for the query in
    /// [`NVIDIA_SMI_ARGV`]. Rows carry exactly nine fields; missing,
    /// non-finite, or after-quote garbage is an error, never a defaulted
    /// row.
    pub fn parse(raw: &str) -> Result<Self, HyperCliError> {
        let rows = parse_smi_csv(raw)?;
        let mut parsed_rows = Vec::new();
        for columns in rows {
            if columns.len() != 9 {
                return Err(gpu_invalid(
                    "nvidia-smi CSV rows must contain exactly 9 fields".into(),
                ));
            }
            let name = columns[1].trim();
            if name.is_empty() {
                return Err(gpu_invalid("nvidia-smi GPU name must be nonblank".into()));
            }
            let index = smi_number(&columns[0], "index")?;
            if index.fract() != 0.0 || index < 0.0 {
                return Err(gpu_invalid(
                    "nvidia-smi index must be a nonnegative integer".into(),
                ));
            }
            parsed_rows.push(NvidiaSmiRow {
                index: index as i64,
                name: name.to_owned(),
                temperature: smi_number(&columns[2], "temperature")?,
                utilization: smi_number(&columns[3], "utilization")?,
                memory_utilization: smi_number(&columns[4], "memory utilization")?,
                memory_total: smi_number(&columns[5], "memory total")?,
                memory_used: smi_number(&columns[6], "memory used")?,
                memory_free: smi_number(&columns[7], "memory free")?,
                power_draw: smi_number(&columns[8], "power draw")?,
            });
        }
        Ok(NvidiaSmi {
            raw: raw.to_owned(),
            rows: parsed_rows,
        })
    }
}

fn smi_number(value: &str, field: &str) -> Result<f64, HyperCliError> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Err(gpu_invalid(format!("nvidia-smi {field} is missing")));
    }
    trimmed
        .parse::<f64>()
        .map_err(|_| gpu_invalid(format!("nvidia-smi {field} is not finite")))
        .and_then(|parsed| {
            if parsed.is_finite() {
                Ok(parsed)
            } else {
                Err(gpu_invalid(format!("nvidia-smi {field} is not finite")))
            }
        })
}

/// CSV parser mirroring ts parseCsv: quote-aware, CRLF/CR/LF tolerant,
/// refuses content after a closing quote and unterminated quotes.
fn parse_smi_csv(raw: &str) -> Result<Vec<Vec<String>>, HyperCliError> {
    let mut rows: Vec<Vec<String>> = Vec::new();
    let mut row: Vec<String> = Vec::new();
    let mut field = String::new();
    let mut quoted = false;
    let mut closed_quote = false;
    let mut touched = false;
    let characters: Vec<char> = raw.chars().collect();
    let mut index = 0usize;
    let end_field = |row: &mut Vec<String>, field: &mut String, closed_quote: &mut bool| {
        row.push(std::mem::take(field));
        *closed_quote = false;
    };
    while index < characters.len() {
        let character = characters[index];
        touched = true;
        index += 1;
        if quoted {
            if character == '"' {
                if index < characters.len() && characters[index] == '"' {
                    field.push('"');
                    index += 1;
                } else {
                    quoted = false;
                    closed_quote = true;
                }
            } else {
                field.push(character);
            }
            continue;
        }
        if closed_quote {
            if character == ',' {
                end_field(&mut row, &mut field, &mut closed_quote);
            } else if character == '\n' {
                end_field(&mut row, &mut field, &mut closed_quote);
                if row.iter().any(|value| !value.trim().is_empty()) {
                    rows.push(std::mem::take(&mut row));
                } else {
                    row.clear();
                }
                touched = false;
            } else if character == '\r' {
                if index < characters.len() && characters[index] == '\n' {
                    index += 1;
                }
                end_field(&mut row, &mut field, &mut closed_quote);
                if row.iter().any(|value| !value.trim().is_empty()) {
                    rows.push(std::mem::take(&mut row));
                } else {
                    row.clear();
                }
                touched = false;
            } else {
                return Err(gpu_invalid(
                    "nvidia-smi CSV has content after a closing quote".into(),
                ));
            }
            continue;
        }
        if character == '"' {
            if !field.trim().is_empty() {
                return Err(gpu_invalid("nvidia-smi CSV has an unexpected quote".into()));
            }
            field.clear();
            quoted = true;
        } else if character == ',' {
            end_field(&mut row, &mut field, &mut closed_quote);
        } else if character == '\n' || character == '\r' {
            if character == '\r' && index < characters.len() && characters[index] == '\n' {
                index += 1;
            }
            end_field(&mut row, &mut field, &mut closed_quote);
            if row.iter().any(|value| !value.trim().is_empty()) {
                rows.push(std::mem::take(&mut row));
            } else {
                row.clear();
            }
            touched = false;
        } else {
            field.push(character);
        }
    }
    if quoted {
        return Err(gpu_invalid(
            "nvidia-smi CSV has an unterminated quote".into(),
        ));
    }
    if touched {
        end_field(&mut row, &mut field, &mut closed_quote);
        if row.iter().any(|value| !value.trim().is_empty()) {
            rows.push(row);
        }
    }
    Ok(rows)
}

/// Construct the credential-free recipe (ts `vllmRecipe`).
pub fn vllm_recipe(options: &VllmRecipeOptions<'_>) -> Result<VllmRecipe, HyperCliError> {
    let args = options.args.unwrap_or(&[]);
    if args.iter().any(|argument| argument.contains('\0')) {
        return Err(gpu_invalid("vLLM args must be NUL-free strings".into()));
    }
    let steps = options.steps.clone().unwrap_or_else(default_vllm_steps);
    if options.runtime_seconds.is_some()
        && options.runtime.is_some()
        && options.runtime_seconds != options.runtime
    {
        return Err(gpu_invalid(
            "runtime and runtimeSeconds must match when both are supplied".into(),
        ));
    }
    let model = nonblank(options.model, None, "model")?;
    let image = nonblank(options.image, Some(DEFAULT_VLLM_IMAGE), "image")?;
    let served_name = nonblank(options.served_name, Some(&model), "servedName")?;
    let gpu_type = nonblank(options.gpu_type, Some("l40s"), "gpuType")?;
    Ok(VllmRecipe {
        model,
        image,
        served_name,
        gpu_type,
        port: positive_integer_u32(options.port, 8000, "port", Some(65535))?,
        gpu_count: positive_integer_u32(options.gpu_count, 1, "gpuCount", None)?,
        region: options.region.unwrap_or_default().to_owned(),
        runtime_seconds: options
            .runtime_seconds
            .or(options.runtime)
            .unwrap_or(3600)
            .max(1),
        interruptible: options.interruptible.unwrap_or(true),
        args: args.to_vec(),
        steps,
    })
}

/// Exact vLLM argv; no shell is involved in its construction.
pub fn vllm_argv(options: &VllmRecipeOptions<'_>) -> Result<Vec<String>, HyperCliError> {
    let recipe = vllm_recipe(options)?;
    Ok(vec![
        "vllm".to_owned(),
        "serve".to_owned(),
        recipe.model,
        "--host".to_owned(),
        "0.0.0.0".to_owned(),
        "--port".to_owned(),
        recipe.port.to_string(),
        "--served-model-name".to_owned(),
        recipe.served_name,
        "--tensor-parallel-size".to_owned(),
        recipe.gpu_count.to_string(),
    ]
    .into_iter()
    .chain(recipe.args)
    .collect())
}

fn posix_quote(argument: &str) -> String {
    let safe = !argument.is_empty()
        && argument.bytes().all(|byte| {
            byte.is_ascii_alphanumeric()
                || matches!(
                    byte,
                    b'_' | b'@' | b'%' | b'+' | b'=' | b':' | b',' | b'.' | b'/' | b'-'
                )
        });
    if safe {
        argument.to_owned()
    } else {
        format!("'{}'", argument.replace('\'', "'\"'\"'"))
    }
}

/// Serialize exact argv for the Jobs create command-string transport.
pub fn vllm_command(options: &VllmRecipeOptions<'_>) -> Result<String, HyperCliError> {
    Ok(vllm_argv(options)?
        .iter()
        .map(|argument| posix_quote(argument))
        .collect::<Vec<_>>()
        .join(" "))
}

/// One portable GPU metric row.
#[derive(Clone, Debug, PartialEq)]
pub struct GpuMetrics {
    pub index: i64,
    pub name: String,
    pub utilization: f64,
    pub memory_used: f64,
    pub memory_total: f64,
    pub power_draw: f64,
}

/// One timestamped sample of GPU metrics.
#[derive(Clone, Debug, PartialEq)]
pub struct GpuMetricSample {
    pub at: String,
    pub gpus: Vec<GpuMetrics>,
}

/// One graphed point.
#[derive(Clone, Debug, PartialEq)]
pub struct NvtopGraphPoint {
    pub at: String,
    pub utilization: f64,
    /// Used/total memory percent; absent when total memory was not observed.
    pub memory_percent: Option<f64>,
    pub power_draw: f64,
}

/// One per-GPU series.
#[derive(Clone, Debug, PartialEq)]
pub struct NvtopGraphSeries {
    pub index: i64,
    pub name: String,
    /// Sparse observed points: missing GPUs and intervals are never
    /// interpolated.
    pub points: Vec<NvtopGraphPoint>,
}

/// The nvtop-style chart shape.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct NvtopGraph {
    pub gpus: Vec<NvtopGraphSeries>,
}

/// One history row with an honestly derivable memory percentage.
#[derive(Clone, Debug, PartialEq)]
pub struct GpuMetricHistorySample {
    pub at: String,
    pub gpus: Vec<GpuMetricHistoryRow>,
}

/// One GPU's history row.
#[derive(Clone, Debug, PartialEq)]
pub struct GpuMetricHistoryRow {
    pub index: i64,
    pub utilization: f64,
    pub memory_percent: f64,
    pub power_draw: f64,
}

fn field_finite(gpu: &GpuMetrics, field: &str) -> Result<f64, HyperCliError> {
    let value = match field {
        "utilization" => gpu.utilization,
        "memoryUsed" => gpu.memory_used,
        "memoryTotal" => gpu.memory_total,
        "powerDraw" => gpu.power_draw,
        _ => unreachable!("fixed field set"),
    };
    if !value.is_finite() {
        return Err(gpu_invalid(format!("GPU {field} must be finite")));
    }
    Ok(value)
}

fn graph_point(at: &str, gpu: &GpuMetrics) -> Result<NvtopGraphPoint, HyperCliError> {
    for field in ["utilization", "memoryUsed", "memoryTotal", "powerDraw"] {
        field_finite(gpu, field)?;
    }
    if gpu.index < 0 {
        return Err(gpu_invalid(
            "GPU index must be a nonnegative integer".into(),
        ));
    }
    Ok(NvtopGraphPoint {
        at: at.to_owned(),
        utilization: gpu.utilization,
        memory_percent: (gpu.memory_total > 0.0)
            .then(|| gpu.memory_used / gpu.memory_total * 100.0),
        power_draw: gpu.power_draw,
    })
}

/// Keyed timestamp ordering for stable graphs (ts sortedSamples: parse
/// instant, tie-break by arrival order).
fn sorted_samples(samples: &[GpuMetricSample]) -> Result<Vec<&GpuMetricSample>, HyperCliError> {
    let mut keyed: Vec<(f64, usize, &GpuMetricSample)> = Vec::new();
    for (order, sample) in samples.iter().enumerate() {
        let at = parse_rfc3339_ms(&sample.at)?;
        keyed.push((at, order, sample));
    }
    keyed.sort_by(|left, right| {
        left.0
            .partial_cmp(&right.0)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then(left.1.cmp(&right.1))
    });
    Ok(keyed.into_iter().map(|(_, _, sample)| sample).collect())
}

fn parse_rfc3339_ms(stamp: &str) -> Result<f64, HyperCliError> {
    let at = iso_ms_epoch(stamp)
        .ok_or_else(|| gpu_invalid("GPU sample at must be an RFC 3339 timestamp".into()))?;
    Ok(at)
}

/// Minimal RFC 3339 instant reader (whole-second precision is enough for
/// ordering; no date machinery enters this crate's dependencies).
fn iso_ms_epoch(stamp: &str) -> Option<f64> {
    let bytes = stamp.as_bytes();
    if bytes.len() < 20
        || bytes[4] != b'-'
        || bytes[7] != b'-'
        || (bytes[10] != b'T' && bytes[10] != b't' && bytes[10] != b' ')
        || bytes[13] != b':'
        || bytes[16] != b':'
    {
        return None;
    }
    let year: i64 = stamp.get(0..4)?.parse().ok()?;
    let month: i64 = stamp.get(5..7)?.parse().ok()?;
    let day: i64 = stamp.get(8..10)?.parse().ok()?;
    let hour: i64 = stamp.get(11..13)?.parse().ok()?;
    let minute: i64 = stamp.get(14..16)?.parse().ok()?;
    let second: i64 = stamp.get(17..19)?.parse().ok()?;
    if !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || hour > 23
        || minute > 59
        || second > 60
    {
        return None;
    }
    // Days since epoch by civil-calendar math (Howard Hinnant's algorithm),
    // sufficient for ordering-only use.
    let years = if month <= 2 { year - 1 } else { year };
    let era = if years >= 0 { years } else { years - 399 } / 400;
    let year_of_era = years - era * 400;
    let day_of_year = (153 * (if month > 2 { month - 3 } else { month + 9 }) + 2) / 5 + day - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    let days = era * 146_097 + day_of_era - 719_468;
    let seconds = days * 86_400 + hour * 3_600 + minute * 60 + second;
    // Fractional seconds extend only ordering fidelity.
    let mut fractional = 0.0f64;
    if bytes.len() > 19 {
        let rest = &stamp[19..];
        if let Some(fraction_text) = rest.strip_prefix('.') {
            let digits: String = fraction_text
                .chars()
                .take_while(|character| character.is_ascii_digit())
                .collect();
            if !digits.is_empty() {
                fractional = format!("0.{digits}").parse().unwrap_or(0.0);
            }
        }
    }
    Some(seconds as f64 + fractional)
}

/// Build sparse, time-ordered per-GPU series suitable for nvtop-style
/// charts.
pub fn build_nvtop_graph(samples: &[GpuMetricSample]) -> Result<NvtopGraph, HyperCliError> {
    let mut series: Vec<NvtopGraphSeries> = Vec::new();
    for sample in sorted_samples(samples)? {
        for gpu in &sample.gpus {
            let point = graph_point(&sample.at, gpu)?;
            match series.iter_mut().find(|entry| entry.index == gpu.index) {
                Some(entry) => {
                    entry.name = gpu.name.clone();
                    entry.points.push(point);
                }
                None => series.push(NvtopGraphSeries {
                    index: gpu.index,
                    name: gpu.name.clone(),
                    points: vec![point],
                }),
            }
        }
    }
    series.sort_by_key(|entry| entry.index);
    Ok(NvtopGraph { gpus: series })
}

/// Artifact history retaining only rows with an honestly derivable
/// used-memory percentage.
pub fn gpu_metric_history(
    samples: &[GpuMetricSample],
) -> Result<Vec<GpuMetricHistorySample>, HyperCliError> {
    let mut history = Vec::new();
    for sample in sorted_samples(samples)? {
        let mut rows = Vec::new();
        for gpu in &sample.gpus {
            let point = graph_point(&sample.at, gpu)?;
            if let Some(memory_percent) = point.memory_percent {
                rows.push(GpuMetricHistoryRow {
                    index: gpu.index,
                    utilization: point.utilization,
                    memory_percent,
                    power_draw: point.power_draw,
                });
            }
        }
        history.push(GpuMetricHistorySample {
            at: sample.at.clone(),
            gpus: rows,
        });
    }
    Ok(history)
}

/// One parsed Prometheus sample row.
#[derive(Clone, Debug, PartialEq)]
struct PrometheusSample {
    name: String,
    labels: Vec<(String, String)>,
    value: f64,
}

fn valid_metric_name(name: &str) -> bool {
    let mut characters = name.chars();
    matches!(characters.next(), Some(first) if first.is_ascii_alphabetic() || first == '_' || first == ':')
        && name.chars().all(|character| {
            character.is_ascii_alphanumeric() || character == '_' || character == ':'
        })
}

fn prometheus_sample(line: &str) -> Option<PrometheusSample> {
    let trimmed = line.trim();
    // Shape: NAME ["{" LABELS "}"] VALUE [ TIMESTAMP ]
    let (name, labels_part, value_part) = if let Some(open) = trimmed.find('{') {
        let name = &trimmed[..open];
        let rest = &trimmed[open + 1..];
        let close = rest.find('}')?;
        (name, &rest[..close], rest[close + 1..].trim())
    } else {
        match trimmed.split_once(char::is_whitespace) {
            Some((name, rest)) => (name, "", rest.trim()),
            None => (trimmed, "", ""),
        }
    };
    if !valid_metric_name(name) {
        return None;
    }
    let value_text = value_part
        .split(char::is_whitespace)
        .next()
        .unwrap_or_default();
    let value: f64 = value_text.parse().ok()?;
    if !value.is_finite() {
        return None;
    }
    let labels = prometheus_labels(labels_part)?;
    Some(PrometheusSample {
        name: name.to_owned(),
        labels,
        value,
    })
}

fn prometheus_labels(input: &str) -> Option<Vec<(String, String)>> {
    // Names are [A-Za-z_][A-Za-z0-9_]* exactly like the ts parser.
    fn label_name(rest: &str) -> Option<(usize, &str)> {
        let mut end = 0;
        for (index, character) in rest.char_indices() {
            let accepted = character.is_ascii_alphabetic() && index == 0
                || index > 0 && (character.is_ascii_alphanumeric() || character == '_');
            if !accepted {
                break;
            }
            end = index + character.len_utf8();
        }
        if end == 0 {
            return None;
        }
        Some((end, &rest[..end]))
    }
    let mut labels = Vec::new();
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return Some(labels);
    }
    let mut remaining = trimmed;
    loop {
        let rest = remaining.trim_start();
        let (name_len, name) = label_name(rest)?;
        let rest = rest[name_len..].trim_start();
        let rest = rest.strip_prefix('=')?.trim_start();
        let rest = rest.strip_prefix('"')?;
        let mut value = String::new();
        let mut closed = false;
        let mut consumed = rest;
        for (position, character) in rest.char_indices() {
            match character {
                '"' => {
                    closed = true;
                    consumed = &rest[position + 1..];
                    break;
                }
                '\\' => {
                    let escaped = rest[position + 1..].chars().next()?;
                    match escaped {
                        'n' => value.push('\n'),
                        '\\' | '"' => value.push(escaped),
                        _ => return None,
                    }
                    consumed = &rest[position + 1 + escaped.len_utf8()..];
                }
                _ => value.push(character),
            }
        }
        if !closed || name.is_empty() {
            return None;
        }
        if labels
            .iter()
            .any(|(existing, _): &(String, String)| existing == name)
        {
            return None;
        }
        labels.push((name.to_owned(), value));
        // Only the last label may end the row; every other must continue
        // with a comma - trailing content without a comma is a parse error.
        let after = consumed.trim_start();
        if after.is_empty() {
            return Some(labels);
        }
        remaining = after.strip_prefix(',')?;
    }
}

/// The vLLM stats projection (ts `VllmStats`): every field absent rather
/// than zero when not observed.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct VllmStats {
    pub model: String,
    pub running: Option<u64>,
    pub waiting: Option<u64>,
    pub kv_cache_usage_percent: Option<f64>,
    pub prompt_tokens: Option<u64>,
    pub generation_tokens: Option<u64>,
    pub successful_requests: Option<u64>,
}

fn whole(value: f64) -> Option<u64> {
    if value.fract() == 0.0 && value >= 0.0 {
        return Some(value as u64);
    }
    None
}

/// Parse only exact vLLM metrics for `model`, preserving absence rather than
/// manufacturing zero.
pub fn parse_vllm_metrics(raw: &str, model: &str) -> Result<VllmStats, HyperCliError> {
    let selected_model = nonblank(Some(model), None, "model")?;
    let mut selected: Vec<PrometheusSample> = Vec::new();
    for line in raw.split(['\r', '\n']) {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        if let Some(sample) = prometheus_sample(trimmed) {
            if sample
                .labels
                .iter()
                .any(|(key, value)| key == "model_name" && value == &selected_model)
            {
                selected.push(sample);
            }
        }
    }
    let pick = |name: &str| -> Result<Option<f64>, HyperCliError> {
        let matching: Vec<&PrometheusSample> = selected
            .iter()
            .filter(|sample| sample.name == name)
            .collect();
        if matching.is_empty() {
            return Ok(None);
        }
        if matching
            .iter()
            .any(|sample| sample.value != matching[0].value)
        {
            return Err(gpu_invalid(format!(
                "{name} has multiple different values for the selected model"
            )));
        }
        Ok(Some(matching[0].value))
    };
    let request_samples: Vec<&PrometheusSample> = selected
        .iter()
        .filter(|sample| sample.name == "vllm:request_success_total")
        .collect();
    let running = pick("vllm:num_requests_running")?;
    let waiting = pick("vllm:num_requests_waiting")?;
    let kv_cache_usage = pick("vllm:kv_cache_usage_perc")?;
    let prompt_tokens = pick("vllm:prompt_tokens_total")?;
    let generation_tokens = pick("vllm:generation_tokens_total")?;
    let successful_requests = (!request_samples.is_empty()).then(|| {
        request_samples
            .iter()
            .map(|sample| sample.value)
            .fold(0.0f64, |total, value| total + value)
    });
    Ok(VllmStats {
        model: selected_model,
        running: running.and_then(whole),
        waiting: waiting.and_then(whole),
        kv_cache_usage_percent: kv_cache_usage.map(|value| value * 100.0),
        prompt_tokens: prompt_tokens.and_then(whole),
        generation_tokens: generation_tokens.and_then(whole),
        successful_requests: successful_requests.and_then(whole),
    })
}
