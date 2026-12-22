/// Normalize a Slack relay base URL (ts channels.ts
/// `normalizeSlackRelayBaseUrl`): http or https only, public alias hosts
/// fold to the relay hosts, and query/fragment/path are dropped. Empty or
/// invalid input errors; it never silently defaults.
pub fn normalize_slack_relay_base_url(relay_base_url: &str) -> Result<String, String> {
    let normalized = relay_base_url.trim();
    if normalized.is_empty() {
        return Err("Slack relay base URL is required".to_owned());
    }
    let parsed = match url::Url::parse(normalized) {
        Ok(parsed) => parsed,
        Err(_) => return Err("Slack relay base URL is invalid".to_owned()),
    };
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("Slack relay base URL must use http or https".to_owned());
    }
    let host = parsed.host_str().unwrap_or_default().to_ascii_lowercase();
    let mut output = parsed.clone();
    let folded = match host.as_str() {
        "api.agents.hypercli.com" => Some("api.hypercli.com"),
        "api.agents.dev.hypercli.com" => Some("api.dev.hypercli.com"),
        _ => None,
    };
    if let Some(folded) = folded {
        let _ = output.set_host(Some(folded));
    }
    output.set_path("");
    output.set_query(None);
    output.set_fragment(None);
    Ok(output.as_str().trim_end_matches('/').to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slack_relay_normalization_folds_aliases_and_drops_extras() {
        assert_eq!(
            normalize_slack_relay_base_url("https://api.agents.hypercli.com").unwrap(),
            "https://api.hypercli.com"
        );
        assert_eq!(
            normalize_slack_relay_base_url("https://api.agents.dev.hypercli.com").unwrap(),
            "https://api.dev.hypercli.com"
        );
        assert_eq!(
            normalize_slack_relay_base_url(" https://relay.example:8443/base?token=1#x ").unwrap(),
            "https://relay.example:8443"
        );
        // The ts export requires an explicit scheme; empty input and
        // non-http schemes both error, never silently default.
        assert!(normalize_slack_relay_base_url("").is_err());
        assert!(normalize_slack_relay_base_url("ftp://x").is_err());
        assert!(normalize_slack_relay_base_url("irc.example").is_err());
        // The HyperCliClient family adds https for a missing scheme.
        assert_eq!(
            crate::HyperCliClient::normalize_slack_relay_base_url("api.agents.hypercli.com"),
            "https://api.hypercli.com"
        );
    }
}
