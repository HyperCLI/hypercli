use crate::{HyperCliError, JobsClient};
use regex::Regex;
use std::collections::{BTreeMap, HashMap};
use std::sync::LazyLock;
use std::time::{SystemTime, UNIX_EPOCH};

/// Cumulative observations from one model on one job-local vLLM server.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct VllmTotals {
    pub model: String,
    /// UTC client receipt time, in RFC 3339 format.
    pub fetched_at: String,
    pub prompt_tokens: Option<u64>,
    pub generation_tokens: Option<u64>,
    pub successful_requests: Option<u64>,
    pub preemptions: Option<u64>,
    pub prefix_cache_queries: Option<u64>,
    pub prefix_cache_hits: Option<u64>,
}

const FETCH_SCRIPT: &str = "import sys, urllib.request; sys.stdout.write(urllib.request.urlopen(sys.argv[1], timeout=10).read().decode('utf-8'))";
const FAMILIES: [&[&str]; 6] = [
    &["vllm:prompt_tokens_total"],
    &["vllm:generation_tokens_total"],
    &["vllm:request_success_total"],
    &["vllm:num_preemptions_total", "vllm:num_preemptions"],
    &[
        "vllm:prefix_cache_queries_total",
        "vllm:prefix_cache_queries",
    ],
    &["vllm:prefix_cache_hits_total", "vllm:prefix_cache_hits"],
];
static SAMPLE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^([a-zA-Z_:][a-zA-Z_0-9:]*)\{(.*)\}\s+([+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?)(?:\s+[+-]?[0-9]+)?$").unwrap()
});
static LABEL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"^\s*([a-zA-Z_][a-zA-Z_0-9]*)\s*=\s*"((?:[^"\\]|\\["\\n])*)"\s*(?:,|$)"#).unwrap()
});

fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let year = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let month = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if month <= 2 { year + 1 } else { year }, month, day)
}

fn format_timestamp_millis(ms: i64) -> String {
    let secs = ms.div_euclid(1000);
    let millis = ms.rem_euclid(1000);
    let days = secs.div_euclid(86_400);
    let day_secs = secs.rem_euclid(86_400);
    let (year, month, day) = civil_from_days(days);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{millis:03}Z",
        day_secs / 3600,
        (day_secs / 60) % 60,
        day_secs % 60,
    )
}

#[test]
fn receipt_time_preserves_milliseconds_across_day_boundaries() {
    assert_eq!(format_timestamp_millis(-1), "1969-12-31T23:59:59.999Z");
    assert_eq!(
        format_timestamp_millis(86_400_001),
        "1970-01-02T00:00:00.001Z"
    );
}

fn labels(mut text: &str) -> Option<BTreeMap<&str, String>> {
    let mut labels = BTreeMap::new();
    while !text.is_empty() {
        let label = LABEL.captures(text)?;
        let mut value = String::new();
        let mut chars = label[2].chars();
        while let Some(c) = chars.next() {
            value.push(match c {
                '\\' => match chars.next()? {
                    'n' => '\n',
                    escaped => escaped,
                },
                other => other,
            });
        }
        if labels.insert(label.get(1)?.as_str(), value).is_some() {
            return None;
        }
        text = &text[label.get(0)?.end()..];
    }
    Some(labels)
}

fn counter(text: &str, name: &str) -> Result<Option<u64>, HyperCliError> {
    let (mantissa, exponent) = text.split_once(['e', 'E']).unwrap_or((text, "0"));
    let unsigned = mantissa.trim_start_matches(['+', '-']);
    let (whole, fraction) = unsigned.split_once('.').unwrap_or((unsigned, ""));
    let digits = format!("{whole}{fraction}");
    let digits = digits.trim_start_matches('0');
    if digits.is_empty() {
        return Ok(Some(0));
    }
    if mantissa.starts_with('-') {
        return Ok(None);
    }
    // Strip powers of ten before checking integrality. The result is the
    // significant digits times 10^power; a negative power is fractional.
    let significant = digits.trim_end_matches('0');
    let trailing_zeros = digits.len() - significant.len();
    let exponent = exponent
        .parse::<i64>()
        .unwrap_or(if exponent.starts_with('-') {
            i64::MIN
        } else {
            i64::MAX
        });
    let power = exponent.saturating_add(trailing_zeros as i64 - fraction.len() as i64);
    if power < 0 {
        return Ok(None);
    }
    let overflow = || HyperCliError::InvalidResponse(format!("{name} exceeds u64 range"));
    if power > 19 {
        return Err(overflow());
    }
    let base = significant.parse::<u64>().map_err(|_| overflow())?;
    base.checked_mul(10_u64.pow(power as u32))
        .map(Some)
        .ok_or_else(overflow)
}

fn totals(raw: &str, model: &str, fetched_at: String) -> Result<VllmTotals, HyperCliError> {
    let mut series = HashMap::<_, HashMap<_, u64>>::new();
    for line in raw.lines() {
        let Some(row) = SAMPLE.captures(line.trim()) else {
            continue;
        };
        let name = row.get(1).unwrap().as_str();
        if !FAMILIES.iter().any(|family| family.contains(&name)) {
            continue;
        }
        let Some(labels) = labels(row.get(2).unwrap().as_str()) else {
            continue;
        };
        if labels.get("model_name").map(String::as_str) != Some(model) {
            continue;
        }
        let Some(count) = counter(&row[3], name)? else {
            continue;
        };
        let previous = series.entry(name).or_default().insert(labels, count);
        if previous.is_some_and(|previous| previous != count) {
            return Err(HyperCliError::InvalidResponse(format!(
                "conflicting samples for {name}"
            )));
        }
    }
    let mut sums = [None; 6];
    for (sum, names) in sums.iter_mut().zip(FAMILIES) {
        let mut observed = HashMap::new();
        for name in names.iter().rev() {
            if let Some(values) = series.get(name) {
                observed.extend(values.iter().map(|(key, value)| (key, *value)));
            }
        }
        if !observed.is_empty() {
            *sum = Some(
                observed
                    .into_values()
                    .try_fold(0u64, u64::checked_add)
                    .ok_or_else(|| {
                        HyperCliError::InvalidResponse(format!("{} exceeds u64 range", names[0]))
                    })?,
            );
        }
    }
    let [prompt_tokens, generation_tokens, successful_requests, preemptions, prefix_cache_queries, prefix_cache_hits] =
        sums;
    Ok(VllmTotals {
        model: model.to_owned(),
        fetched_at,
        prompt_tokens,
        generation_tokens,
        successful_requests,
        preemptions,
        prefix_cache_queries,
        prefix_cache_hits,
    })
}

impl JobsClient<'_> {
    /// Fetch cumulative vLLM counters; `None` uses port 8000 and a 30-second exec timeout.
    pub fn vllm_totals(
        &self,
        job_id: &str,
        model: &str,
        port: Option<u16>,
        timeout: Option<u32>,
    ) -> Result<VllmTotals, HyperCliError> {
        if model.trim().is_empty() {
            return Err(HyperCliError::InvalidResponse(
                "model must be a nonblank string".into(),
            ));
        }
        let port = port.unwrap_or(8000);
        if port == 0 {
            return Err(HyperCliError::InvalidResponse(
                "port must be an integer from 1 through 65535".into(),
            ));
        }
        let argv = [
            "python3".into(),
            "-c".into(),
            FETCH_SCRIPT.into(),
            format!("http://127.0.0.1:{port}/metrics"),
        ];
        let result = self.exec(job_id, &argv, timeout.unwrap_or(30))?;
        if result.exit_code != 0 {
            return Err(HyperCliError::InvalidResponse(format!(
                "vLLM metrics exec exited {}: {}",
                result.exit_code,
                result.stderr.trim()
            )));
        }
        let elapsed = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|error| HyperCliError::InvalidResponse(error.to_string()))?;
        totals(
            &result.stdout,
            model,
            format_timestamp_millis(elapsed.as_millis() as i64),
        )
    }
}
