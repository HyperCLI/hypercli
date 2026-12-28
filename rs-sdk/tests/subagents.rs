use hypercli_sdk::subagents::{
    Change, Display, Frame, Position, Request, Row, State, StopReason, Text, ToolStatus, Update,
};
use serde::{de::DeserializeOwned, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

fn fixture() -> Value {
    serde_json::from_str(include_str!("fixtures/subagent-observation.json")).unwrap()
}

fn round_trip<T: DeserializeOwned + Serialize>(json: &Value) -> T {
    let typed: T = serde_json::from_value(json.clone()).unwrap();
    assert_eq!(serde_json::to_value(&typed).unwrap(), *json);
    typed
}

#[test]
fn product_frames_are_distinct_from_chat_and_control() {
    let data = fixture();
    for req in data["requests"].as_array().unwrap() {
        round_trip::<Request>(req);
        if req.get("sessionId").is_some() {
            let mut legacy = req.clone();
            legacy["agentId"] = "ivy".into();
            round_trip::<Request>(&legacy);
        }
    }
    for key in ["responses", "events", "errors"] {
        for frame in data[key].as_array().unwrap() {
            round_trip::<Frame>(frame);
        }
    }
    for update in data["updates"].as_array().unwrap() {
        round_trip::<Update>(update);
    }
    for frame in data["invalid"].as_array().unwrap() {
        assert!(
            serde_json::from_value::<Frame>(frame.clone()).is_err(),
            "{frame}"
        );
    }
    for update in data["unsafeUpdates"].as_array().unwrap() {
        assert!(
            serde_json::from_value::<Update>(update.clone()).is_err(),
            "{update}"
        );
    }
    for kind in ["subagentStop", "sessionSubscribe", "session/cancel"] {
        let mut req = data["requests"][1].clone();
        req["type"] = kind.into();
        assert!(serde_json::from_value::<Request>(req).is_err());
    }
}

// Offline fixture oracle for one already-authorized child. No live subscription.
fn replay(data: &Value) -> Result<(), &'static str> {
    let Frame::SubagentReadResult(read) = round_trip(&data["responses"][1]) else {
        panic!()
    };
    let Frame::SubagentSubscribed {
        subscription_id,
        mut position,
        ..
    } = round_trip(&data["responses"][2])
    else {
        panic!()
    };
    assert_eq!(position, read.as_of);
    let mut current = read.current.run_id.clone();
    let mut runs = read
        .previous_runs
        .into_iter()
        .chain([read.current])
        .map(|run| (run.run_id.clone(), run))
        .collect::<BTreeMap<_, _>>();
    let mut rows = BTreeMap::<u64, Row>::new();
    let mut record = |row: Row| {
        let Display::SessionUpdate { params } = &row.acp;
        if params.session_id != read.child_id {
            return Err("wrong child");
        }
        if let Some(old) = rows.insert(row.seq, row.clone()) {
            if old != row {
                return Err("conflicting sequence");
            }
        }
        Ok(())
    };

    // The latest Tail already contains K5. It does not subsume K4 status.
    let Frame::SubagentTailResult {
        as_of,
        items,
        next_cursor,
        ..
    } = round_trip(&data["responses"][3])
    else {
        panic!()
    };
    assert_eq!(as_of, Position("k5".into()));
    assert!(items.windows(2).all(|pair| pair[0].seq > pair[1].seq));
    for row in items {
        record(row)?;
    }
    for event in data["events"].as_array().unwrap() {
        let Frame::SubagentEvent(event) = round_trip(event) else {
            panic!()
        };
        if event.subscription_id != subscription_id {
            return Err("wrong subscription");
        }
        if event.position == position {
            continue;
        }
        if event.previous_position != position {
            return Err("resync_required");
        }
        match event.change {
            Change::Roster { .. } => return Err("wrong subscription"),
            Change::Status {
                current_run_id,
                status,
            } => {
                current = current_run_id;
                if runs
                    .get(&status.run_id)
                    .is_none_or(|old| old.revision < status.revision)
                {
                    runs.insert(status.run_id.clone(), status);
                }
            }
            Change::Item { item } => record(item)?,
        }
        position = event.position;
        if position == as_of {
            assert_eq!(runs[&current].activity.as_deref(), Some("Finishing"));
        }
    }

    // An older page may arrive after live completion.
    let Request::SubagentTail { cursor, .. } = round_trip(&data["requests"][4]) else {
        panic!()
    };
    assert_eq!(cursor, next_cursor);
    let Frame::SubagentTailResult {
        as_of: older,
        items,
        ..
    } = round_trip(&data["responses"][4])
    else {
        panic!()
    };
    assert_eq!(older, as_of);
    for row in items {
        record(row)?;
    }
    assert_eq!(position, Position("k9".into()));
    assert_eq!(current, "r2");
    assert_eq!(runs["r2"].state, State::Idle);
    assert_eq!(runs["r2"].stop_reason, Some(StopReason::EndTurn));
    assert_eq!(runs["r1"].stop_reason, Some(StopReason::Error));
    assert_eq!(runs["r0"].stop_reason, Some(StopReason::Cancelled));
    assert!(rows.values().all(|row| row.run_id != "r0"));

    let mut tools = BTreeMap::new();
    let mut text = String::new();
    for row in rows.into_values() {
        let Display::SessionUpdate { params } = row.acp;
        let key = (row.run_id, row.item_id);
        match params.update {
            Update::ToolCall {
                tool_call_id,
                title,
                status,
            } => {
                tools.insert(key, (tool_call_id, title, status, row.revision));
            }
            Update::ToolCallUpdate {
                tool_call_id,
                title,
                status,
            } => {
                let base = tools.get_mut(&key).ok_or("missing base")?;
                if base.0 != tool_call_id || base.3 + 1 != row.revision {
                    return Err("patch gap");
                }
                if let Some(title) = title {
                    base.1 = title
                }
                base.2 = status.or(base.2.take());
                base.3 = row.revision;
            }
            Update::AgentMessageChunk {
                content: Text::Text { text: delta },
                ..
            } => text.push_str(&delta),
            _ => panic!("unexpected timer update"),
        }
    }
    assert_eq!(text, "Timer done.");
    assert_eq!(tools[&("r1".into(), "i".into())].1, "Earlier timer");
    let later = &tools[&("r2".into(), "i".into())];
    assert_eq!(later.1, "Wait");
    assert_eq!(later.2, Some(ToolStatus::Completed));
    Ok(())
}

#[test]
fn tail_and_buffered_events_converge_across_runs() {
    let mut data = fixture();
    replay(&data).unwrap();
    let events = data["events"].as_array_mut().unwrap();
    events.insert(4, events[3].clone());
    replay(&data).unwrap();
}

#[test]
fn missing_or_conflicting_evidence_does_not_invent_progress() {
    let mut data = fixture();
    data["events"].as_array_mut().unwrap().remove(0);
    assert_eq!(replay(&data), Err("resync_required"));
    let mut data = fixture();
    data["responses"][3]["items"].as_array_mut().unwrap().pop();
    assert_eq!(replay(&data), Err("missing base"));
    let mut data = fixture();
    data["events"][2]["item"]["revision"] = 4.into();
    assert_eq!(replay(&data), Err("patch gap"));
    let mut data = fixture();
    data["events"][1]["item"]["itemId"] = "other".into();
    assert_eq!(replay(&data), Err("conflicting sequence"));
    let mut data = fixture();
    data["events"][1]["item"]["acp"]["params"]["sessionId"] = "sibling".into();
    assert_eq!(replay(&data), Err("wrong child"));
}
