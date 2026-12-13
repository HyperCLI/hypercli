//! Opt-in formatting for complete, user-authored Room drafts.

use crate::HyperCliError;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RoomPromptDraft {
    Raw(String),
    Guided {
        purpose: String,
        style: String,
        rules: Vec<String>,
    },
}

// ECMAScript whitespace, matching the TypeScript formatter and frozen 084.
fn space(c: char) -> bool {
    c == '\u{feff}' || (c != '\u{85}' && c.is_whitespace())
}

fn check_text(text: &str) -> Result<(), HyperCliError> {
    if text.contains('\0') {
        return Err(HyperCliError::Transport("Invalid Room prompt".into()));
    }
    Ok(())
}

/// Format a complete guided draft, or return raw Markdown verbatim.
pub fn format_room_prompt(draft: &RoomPromptDraft) -> Result<String, HyperCliError> {
    let (purpose, style, rules) = match draft {
        RoomPromptDraft::Raw(text) => {
            check_text(text)?;
            return Ok(text.clone());
        }
        RoomPromptDraft::Guided {
            purpose,
            style,
            rules,
        } => (purpose, style, rules),
    };
    let mut sections = Vec::new();
    for (heading, text) in [("Purpose", purpose), ("Style", style)] {
        check_text(text)?;
        if !text.trim_matches(space).is_empty() {
            let body = text.replace("\r\n", "\n").replace('\r', "\n");
            sections.push(format!("## {heading}\n{body}"));
        }
    }
    let mut bullets = Vec::new();
    for rule in rules {
        check_text(rule)?;
        for line in rule.split(['\r', '\n']) {
            if !line.trim_matches(space).is_empty() {
                bullets.push(format!("- {line}"));
            }
        }
    }
    if !bullets.is_empty() {
        sections.push(format!("## Rules\n{}", bullets.join("\n")));
    }
    Ok(sections.join("\n\n"))
}

fn ambiguous(line: &str) -> bool {
    let line = line.trim_start_matches(space);
    let rest = line.trim_start_matches('#');
    line.starts_with("```")
        || line.starts_with("~~~")
        || ((1..=6).contains(&(line.len() - rest.len()))
            && (rest.is_empty() || rest.starts_with(space)))
}

/// Reopen only a canonical draft that formats back to exactly the same text.
pub fn unroll_room_prompt(prompt: &str) -> Result<RoomPromptDraft, HyperCliError> {
    check_text(prompt)?;
    let raw = || Ok(RoomPromptDraft::Raw(prompt.to_owned()));
    let mut purpose = String::new();
    let mut style = String::new();
    let mut rules = Vec::new();
    if !prompt.is_empty() {
        let Some(text) = prompt.strip_prefix("## ") else {
            return raw();
        };
        if text.contains('\r') || text.ends_with('\n') {
            return raw();
        }
        let mut previous = 0;
        for section in text.split("\n\n## ") {
            let Some((heading, body)) = section.split_once('\n') else {
                return raw();
            };
            if body.split('\n').any(ambiguous) {
                return raw();
            }
            match heading {
                "Purpose" if previous == 0 => {
                    purpose = body.to_owned();
                    previous = 1;
                }
                "Style" if previous < 2 => {
                    style = body.to_owned();
                    previous = 2;
                }
                "Rules" if previous < 3 => {
                    for line in body.split('\n') {
                        let Some(rule) = line.strip_prefix("- ") else {
                            return raw();
                        };
                        rules.push(rule.to_owned());
                    }
                    previous = 3;
                }
                _ => return raw(),
            }
        }
    }
    let draft = RoomPromptDraft::Guided {
        purpose,
        style,
        rules,
    };
    if format_room_prompt(&draft)? == prompt {
        Ok(draft)
    } else {
        raw()
    }
}
