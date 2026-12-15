//! ComfyUI workflow engine (py hypercli/job/comfyui.ts/py references, ts
//! job/comfyui.ts): the pure graph -> API-format conversion surface over
//! `serde_json::Value`, mirroring the sibling SDKs' dict semantics node for
//! node. serde_json's `preserve_order` feature (workspace-wide) keeps Map
//! insertion order, which this engine's positional widget mapping depends
//! on.

use serde_json::{Map, Value};

/// Options for [`apply_params`] named like the py kwargs.
#[derive(Clone, Debug, Default)]
pub struct ComfyWorkflowParams<'params> {
    pub prompt: Option<&'params Value>,
    pub negative: Option<&'params Value>,
    pub width: Option<&'params Value>,
    pub height: Option<&'params Value>,
    pub length: Option<&'params Value>,
    pub batch_size: Option<&'params Value>,
    pub seed: Option<Value>,
    pub steps: Option<&'params Value>,
    pub cfg: Option<&'params Value>,
    pub filename_prefix: Option<&'params Value>,
    /// Node-specific params by id: `{"node_id": {"input": value, ...}}`.
    pub nodes: Option<&'params Map<String, Value>>,
}

/// Find nodes in API-format workflow by class_type and optional
/// case-insensitive title substring (py find_nodes).
pub fn find_nodes<'workflow>(
    workflow: &'workflow Map<String, Value>,
    class_type: &str,
    title_contains: Option<&str>,
) -> Vec<(String, &'workflow Value)> {
    let mut results = Vec::new();
    for (node_id, node) in workflow {
        if node.get("class_type").and_then(Value::as_str) == Some(class_type) {
            match title_contains {
                None => results.push((node_id.clone(), node)),
                Some(needle) => {
                    let title = node
                        .get("_meta")
                        .and_then(|meta| meta.get("title"))
                        .and_then(Value::as_str)
                        .unwrap_or_default();
                    if title
                        .to_ascii_lowercase()
                        .contains(&needle.to_ascii_lowercase())
                    {
                        results.push((node_id.clone(), node));
                    }
                }
            }
        }
    }
    results
}

/// Find the first node matching class_type and the optional title pattern
/// (py find_node).
pub fn find_node<'workflow>(
    workflow: &'workflow Map<String, Value>,
    class_type: &str,
    title_contains: Option<&str>,
) -> Option<(String, &'workflow Value)> {
    find_nodes(workflow, class_type, title_contains)
        .into_iter()
        .next()
}

/// Enable/disable nodes in a graph (UI format) before API conversion
/// (py apply_graph_modes): `mode` is 0 active / 2 muted / 4 bypassed, and
/// `enabled` is the convenient alias for 0/4. Unknown ids are skipped. The
/// graph is mutated in place.
pub fn apply_graph_modes(graph: &mut Value, nodes_config: &Map<String, Value>) {
    let Some(nodes) = graph.get_mut("nodes").and_then(Value::as_array_mut) else {
        return;
    };
    for (raw_id, config) in nodes_config {
        let Some(node) = nodes.iter_mut().find(|node| {
            node.get("id").and_then(Value::as_str) == Some(raw_id.as_str())
                || node
                    .get("id")
                    .and_then(Value::as_i64)
                    .map(|id| id.to_string())
                    .as_deref()
                    == Some(raw_id.as_str())
        }) else {
            continue;
        };
        if let Some(mode) = config.get("mode") {
            node["mode"] = mode.clone();
        } else if let Some(enabled) = config.get("enabled").and_then(Value::as_bool) {
            node["mode"] = Value::from(if enabled { 0 } else { 4 });
        }
    }
}

const CLIP_TEXT_TYPES: [&str; 4] = [
    "CLIPTextEncode",
    "CLIPTextEncodeFlux",
    "CLIPTextEncodeSD3",
    "TextEncodeQwenImageEditPlus",
];

const LATENT_TYPES: [&str; 10] = [
    "EmptySD3LatentImage",
    "EmptyFlux2LatentImage",
    "EmptyLatentImage",
    "EmptyHunyuanLatentVideo",
    "EmptyMochiLatentVideo",
    "EmptyLTXVLatentVideo",
    "WanImageToVideo",
    "WanStartEndFrames",
    "WanFirstLastFrameToVideo",
    "WanHuMoImageToVideo",
];

const SAMPLER_TYPES: [&str; 4] = [
    "KSampler",
    "KSamplerAdvanced",
    "SamplerCustom",
    "SamplerCustomAdvanced",
];

const SAVE_TYPES: [&str; 4] = [
    "SaveImage",
    "SaveVideo",
    "SaveAnimatedWEBP",
    "SaveAnimatedPNG",
];

/// Apply parameters to API-format workflow nodes by finding them by
/// type/title (py apply_params). Unset options leave their nodes alone.
pub fn apply_params(workflow: &mut Map<String, Value>, params: &ComfyWorkflowParams<'_>) {
    let find_first =
        |workflow: &Map<String, Value>, types: &[&str], title: Option<&str>| -> Option<String> {
            for class_type in types {
                if let Some((node_id, _)) = find_node(workflow, class_type, title) {
                    return Some(node_id);
                }
            }
            None
        };

    if let Some(prompt) = params.prompt {
        let target: Option<(String, &'static str)> = {
            let mut found: Option<(String, &'static str)> = None;
            if let Some((node_id, _)) =
                find_node(workflow, "TextEncodeQwenImageEditPlus", Some("Positive"))
            {
                found = Some((node_id, "prompt"));
            }
            if found.is_none() {
                if let Some(node_id) = find_first(workflow, &CLIP_TEXT_TYPES, Some("Positive")) {
                    found = Some((node_id, "text"));
                }
            }
            if found.is_none() {
                for class_type in CLIP_TEXT_TYPES {
                    if let Some((node_id, _)) = find_node(workflow, class_type, None) {
                        found = Some((node_id, "text"));
                        break;
                    }
                }
            }
            found
        };
        if let Some((node_id, field)) = target {
            if let Some(node) = workflow.get_mut(&node_id) {
                if let Some(inputs) = node.get_mut("inputs") {
                    inputs[field] = prompt.clone();
                }
            }
        }
    }

    if let Some(negative) = params.negative {
        let target: Option<(String, &'static str)> = {
            let mut found: Option<(String, &'static str)> = None;
            if let Some((node_id, _)) =
                find_node(workflow, "TextEncodeQwenImageEditPlus", Some("Negative"))
            {
                found = Some((node_id, "prompt"));
            }
            if found.is_none() {
                if let Some(node_id) = find_first(workflow, &CLIP_TEXT_TYPES, Some("Negative")) {
                    found = Some((node_id, "text"));
                }
            }
            found
        };
        if let Some((node_id, field)) = target {
            if let Some(node) = workflow.get_mut(&node_id) {
                if let Some(inputs) = node.get_mut("inputs") {
                    inputs[field] = negative.clone();
                }
            }
        }
    }

    if params.width.is_some() || params.height.is_some() || params.length.is_some() {
        if let Some(node_id) = find_first(workflow, &LATENT_TYPES, None) {
            if let Some(node) = workflow.get_mut(&node_id) {
                for (key, value) in [
                    ("width", params.width),
                    ("height", params.height),
                    ("length", params.length),
                    ("batch_size", params.batch_size),
                ] {
                    if let Some(value) = value {
                        if let Some(inputs) = node.get_mut("inputs") {
                            inputs[key] = value.clone();
                        }
                    }
                }
            }
        }
        // Flux2-style PrimitiveNodes titled "width"/"height".
        for (key, value, title) in [
            ("value", params.width, "width"),
            ("value", params.height, "height"),
        ] {
            if let Some(value) = value {
                if let Some((node_id, _)) = find_node(workflow, "PrimitiveNode", Some(title)) {
                    if let Some(node) = workflow.get_mut(&node_id) {
                        let has_value = node
                            .get("inputs")
                            .and_then(|inputs| inputs.get("value"))
                            .is_some();
                        if has_value {
                            if let Some(inputs) = node.get_mut("inputs") {
                                inputs[key] = value.clone();
                            }
                        }
                    }
                }
            }
        }
    }

    if let Some(seed) = &params.seed {
        let mut applied = false;
        if let Some((node_id, _)) = find_node(workflow, "KSampler", None) {
            if let Some(node) = workflow.get_mut(&node_id) {
                if let Some(inputs) = node.get_mut("inputs") {
                    inputs["seed"] = seed.clone();
                }
                applied = true;
            }
        }
        if !applied {
            let advanced = find_nodes(workflow, "KSamplerAdvanced", None);
            let target: Option<String> = advanced
                .iter()
                .find(|(_, node)| {
                    node.get("inputs")
                        .and_then(|inputs| inputs.get("add_noise"))
                        .and_then(Value::as_str)
                        .is_some_and(|value| value == "enable")
                })
                .map(|(node_id, _)| node_id.clone())
                .or((advanced.len() == 1).then(|| advanced[0].0.clone()));
            if let Some(node_id) = target {
                if let Some(node) = workflow.get_mut(&node_id) {
                    if let Some(inputs) = node.get_mut("inputs") {
                        inputs["noise_seed"] = seed.clone();
                    }
                    applied = true;
                }
            }
        }
        if !applied {
            if let Some((node_id, _)) = find_node(workflow, "RandomNoise", None) {
                if let Some(node) = workflow.get_mut(&node_id) {
                    if let Some(inputs) = node.get_mut("inputs") {
                        inputs["noise_seed"] = seed.clone();
                    }
                }
            }
        }
    }

    if let Some(steps) = params.steps {
        if let Some(node_id) = find_first(workflow, &SAMPLER_TYPES, None) {
            if let Some(node) = workflow.get_mut(&node_id) {
                if let Some(inputs) = node.get_mut("inputs") {
                    inputs["steps"] = steps.clone();
                }
            }
        } else if let Some((node_id, _)) = find_node(workflow, "Flux2Scheduler", None) {
            if let Some(node) = workflow.get_mut(&node_id) {
                if let Some(inputs) = node.get_mut("inputs") {
                    inputs["steps"] = steps.clone();
                }
            }
        }
    }

    if let Some(cfg) = params.cfg {
        if let Some(node_id) = find_first(workflow, &SAMPLER_TYPES, None) {
            if let Some(node) = workflow.get_mut(&node_id) {
                if let Some(inputs) = node.get_mut("inputs") {
                    inputs["cfg"] = cfg.clone();
                }
            }
        } else if let Some((node_id, _)) = find_node(workflow, "FluxGuidance", None) {
            if let Some(node) = workflow.get_mut(&node_id) {
                if let Some(inputs) = node.get_mut("inputs") {
                    inputs["guidance"] = cfg.clone();
                }
            }
        }
    }

    if let Some(prefix) = params.filename_prefix {
        if let Some(node_id) = find_first(workflow, &SAVE_TYPES, None) {
            if let Some(node) = workflow.get_mut(&node_id) {
                if let Some(inputs) = node.get_mut("inputs") {
                    inputs["filename_prefix"] = prefix.clone();
                }
            }
        }
    }

    if let Some(nodes_config) = params.nodes {
        for (node_id, values) in nodes_config {
            let Some(node) = workflow.get_mut(node_id) else {
                continue;
            };
            let node_type = node
                .get("class_type")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned();
            for (key, value) in values.as_object().into_iter().flatten() {
                let field = match (key.as_str(), node_type.contains("Text") || key == "text") {
                    ("image", _) if node_type == "LoadImage" => "image",
                    ("audio", _) if node_type == "LoadAudio" => "audio",
                    (_, true) => "text",
                    _ => key,
                };
                if let Some(inputs) = node.get_mut("inputs").and_then(Value::as_object_mut) {
                    inputs.insert(field.to_owned(), value.clone());
                }
            }
        }
    }
}

/// Check whether a widget value matches the expected input type
/// (ts job/comfyui.ts:45, py _value_matches_type).
pub fn value_matches_type(value: &Value, input_spec: Option<&Value>) -> bool {
    let Some(spec) = input_spec else {
        return true;
    };
    let Some(parts) = spec.as_array() else {
        return true;
    };
    let (type_info, config) = match parts.split_first() {
        Some((first, rest)) => (first, rest.first()),
        None => return true,
    };

    if let Some(options) = type_info.as_array() {
        // Legacy enum shape: membership first, then accept any string.
        if options.contains(value) {
            return true;
        }
        return value
            .as_str()
            .is_some_and(|_| options.iter().any(|option| option.as_str().is_some()));
    }
    let Some(type_name) = type_info.as_str() else {
        return true;
    };
    match type_name {
        "COMBO" => {
            let options = config
                .and_then(Value::as_object)
                .and_then(|config| config.get("options"))
                .and_then(Value::as_array);
            match options {
                Some(options) => {
                    if options.contains(value) {
                        return true;
                    }
                    value.as_str().is_some_and(|_| {
                        !options.is_empty()
                            && options.iter().any(|option| option.as_str().is_some())
                    })
                }
                None => false,
            }
        }
        "INT" | "FLOAT" => value.is_number(),
        "STRING" => value.is_string(),
        "BOOLEAN" => value.is_boolean(),
        // Connection types arrive over links, never as widget values.
        _ => false,
    }
}

/// Expand subgraph/group nodes into their constituent nodes (py
/// expand_subgraphs). Returns a new graph; the input is not modified.
/// Bypassed/muted group nodes drop out with their links.
pub fn expand_subgraphs(graph: &Value) -> Result<Value, String> {
    let Some(subgraph_defs) = graph
        .get("definitions")
        .and_then(|definitions| definitions.get("subgraphs"))
        .and_then(Value::as_array)
    else {
        // Nothing to expand: identity, semantics preserved.
        return Ok(graph.clone());
    };
    if subgraph_defs.is_empty() {
        return Ok(graph.clone());
    }
    let mut graph = graph.clone();
    let mut new_nodes: Vec<Value> = Vec::new();
    let mut new_links: Vec<Value> = Vec::new();
    let mut nodes_to_remove: Vec<i64> = Vec::new();
    let mut links_to_remove: Vec<i64> = Vec::new();

    let next_node_id = graph
        .get("last_node_id")
        .and_then(Value::as_i64)
        .unwrap_or(0)
        + 1;
    let next_link_id = graph
        .get("last_link_id")
        .and_then(Value::as_i64)
        .unwrap_or(0)
        + 1;
    let mut next_node_id = next_node_id;
    let mut next_link_id = next_link_id;

    let nodes_array = graph
        .get("nodes")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut links_array = graph
        .get("links")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    for node in &nodes_array {
        let node_type = node
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned();
        let node_id = node.get("id").and_then(Value::as_i64).unwrap_or_default();
        let mode = node.get("mode").and_then(Value::as_i64).unwrap_or_default();
        let Some(subgraph) = subgraph_defs
            .iter()
            .find(|definition| definition.get("id").and_then(Value::as_str) == Some(&node_type))
        else {
            continue;
        };
        // Bypassed/muted group nodes drop out; links to/from follow.
        if mode == 2 || mode == 4 {
            nodes_to_remove.push(node_id);
            for link in &links_array {
                if let Some(entries) = link.as_array() {
                    if entries.get(1).and_then(Value::as_i64) == Some(node_id)
                        || entries.get(3).and_then(Value::as_i64) == Some(node_id)
                    {
                        links_to_remove.push(entries[0].as_i64().unwrap_or_default());
                    }
                }
            }
            continue;
        }

        let sg_nodes = subgraph
            .get("nodes")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let sg_links = subgraph
            .get("links")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();

        // id mapping: subgraph node id -> fresh graph-unique id.
        let mut id_map = Map::new();
        for sg_node in &sg_nodes {
            let old_id = sg_node
                .get("id")
                .and_then(Value::as_i64)
                .unwrap_or_default();
            id_map.insert(old_id.to_string(), Value::from(next_node_id));
            next_node_id += 1;
        }

        // Proxy widgets forward this group node's widget values.
        let proxy_widgets = node
            .get("properties")
            .and_then(|properties| properties.get("proxyWidgets"))
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let widget_values = node
            .get("widgets_values")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let mut widget_overrides: Map<String, Value> = Map::new();
        for (position, reference) in proxy_widgets.iter().enumerate() {
            let Some(pair) = reference.as_array() else {
                continue;
            };
            let (Some(target), Some(widget_name)) = (pair.first(), pair.get(1)) else {
                continue;
            };
            if position >= widget_values.len() {
                continue;
            }
            widget_overrides
                .entry(target.to_string())
                .or_insert_with(|| Value::Object(Default::default()))
                [widget_name.as_str().unwrap_or_default().to_owned()] =
                widget_values[position].clone();
        }

        let mut expand_batch: Vec<Value> = Vec::new();
        for sg_node in &sg_nodes {
            let old_id = sg_node
                .get("id")
                .and_then(Value::as_i64)
                .unwrap_or_default();
            let mut new_node = sg_node.clone();
            let fresh_id = id_map[&old_id.to_string()].clone();
            new_node["id"] = fresh_id;
            let node_overrides = widget_overrides.get(&old_id.to_string());
            if let Some(overrides) = node_overrides.and_then(Value::as_object) {
                // Dict widgets update by name; list widgets map the text
                // override onto the first positional entry for the two
                // known encoder shapes (py behavior).
                let widget_shape = new_node
                    .get("widgets_values")
                    .map(|widgets| {
                        if widgets.is_object() {
                            "object"
                        } else {
                            "array"
                        }
                    })
                    .unwrap_or("array");
                if widget_shape == "object" {
                    if let Some(existing) = new_node
                        .get_mut("widgets_values")
                        .and_then(Value::as_object_mut)
                    {
                        for (key, value) in overrides {
                            existing.insert(key.clone(), value.clone());
                        }
                    }
                } else {
                    let inner_type = new_node
                        .get("type")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_owned();
                    let applies_text = overrides.contains_key("text")
                        && (inner_type == "CLIPTextEncode" || inner_type == "CLIPTextEncodeFlux");
                    if applies_text {
                        let text_value = overrides.get("text").cloned().unwrap_or(Value::Null);
                        let current = new_node
                            .get("widgets_values")
                            .and_then(Value::as_array)
                            .cloned()
                            .unwrap_or_default();
                        if current.is_empty() {
                            new_node["widgets_values"] = Value::Array(vec![text_value]);
                        } else {
                            let mut updated = current;
                            updated[0] = text_value;
                            new_node["widgets_values"] = Value::Array(updated);
                        }
                    }
                }
            }
            expand_batch.push(new_node);
        }

        // Link remapping: remap ids/nodes, then fix input.link references.
        let mut link_id_map = Map::new();
        for sg_link in &sg_links {
            let fields = link_fields(sg_link);
            let Some((link_id, from_node, from_slot, to_node, to_slot, link_type)) = fields else {
                continue;
            };
            let new_from = id_map
                .get(&from_node.to_string())
                .and_then(Value::as_i64)
                .unwrap_or(from_node);
            let new_to = id_map
                .get(&to_node.to_string())
                .and_then(Value::as_i64)
                .unwrap_or(to_node);
            link_id_map.insert(link_id.to_string(), Value::from(next_link_id));
            new_links.push(Value::Array(vec![
                Value::from(next_link_id),
                Value::from(new_from),
                Value::from(from_slot),
                Value::from(new_to),
                Value::from(to_slot),
                link_type,
            ]));
            next_link_id += 1;
        }
        for expand in &mut expand_batch {
            if let Some(inputs) = expand.get_mut("inputs").and_then(Value::as_array_mut) {
                for input in inputs.iter_mut() {
                    if let Some(old_link) = input.get("link").and_then(Value::as_i64) {
                        if let Some(new_link) = link_id_map.get(&old_link.to_string()) {
                            input["link"] = new_link.clone();
                        }
                    }
                }
            }
        }

        // Rewire external connections: group-node inputs to subgraph
        // internal targets, and group-node outputs to internal sources.
        let sg_inputs = subgraph
            .get("inputs")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let sg_outputs = subgraph
            .get("outputs")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        if let Some(node_inputs) = node.get("inputs").and_then(Value::as_array) {
            for input in node_inputs {
                let Some(link_id) = input.get("link").and_then(Value::as_i64) else {
                    continue;
                };
                let input_name = input.get("name").and_then(Value::as_str);
                let input_label = input.get("label").and_then(Value::as_str);
                for sg_input in &sg_inputs {
                    let name_match = sg_input.get("name").and_then(Value::as_str) == input_name;
                    let label_match = sg_input.get("label").and_then(Value::as_str) == input_label
                        && input_label.is_some();
                    if !name_match && !label_match {
                        continue;
                    }
                    if let Some(internal_ids) = sg_input.get("linkIds").and_then(Value::as_array) {
                        for internal in internal_ids {
                            let internal_id = internal.as_i64().unwrap_or_default();
                            if let Some(Some((_, _, _, to_node, to_slot, _))) =
                                sg_links.iter().map(link_fields).find(
                                    |fields| matches!(fields, Some((id, ..)) if *id == internal_id),
                                )
                            {
                                let target_node = id_map
                                    .get(&to_node.to_string())
                                    .and_then(Value::as_i64)
                                    .unwrap_or(to_node);
                                if let Some(link) = links_array
                                    .iter_mut()
                                    .find(|link| link[0].as_i64() == Some(link_id))
                                {
                                    if let Some(entries) = link.as_array_mut() {
                                        entries[3] = Value::from(target_node);
                                        entries[4] = Value::from(to_slot);
                                    }
                                }
                                break;
                            }
                        }
                    }
                }
            }
        }
        if let Some(node_outputs) = node.get("outputs").and_then(Value::as_array) {
            for output in node_outputs {
                let out_links = output
                    .get("links")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                if out_links.is_empty() {
                    continue;
                }
                if let Some(sg_output) = sg_outputs.first() {
                    if let Some(internal_ids) = sg_output.get("linkIds").and_then(Value::as_array) {
                        for internal in internal_ids {
                            let internal_id = internal.as_i64().unwrap_or_default();
                            if let Some(Some((_, from_node, from_slot, ..))) =
                                sg_links.iter().map(link_fields).find(
                                    |fields| matches!(fields, Some((id, ..)) if *id == internal_id),
                                )
                            {
                                let source_node = id_map
                                    .get(&from_node.to_string())
                                    .and_then(Value::as_i64)
                                    .unwrap_or(from_node);
                                for external in &out_links {
                                    let external_id = external.as_i64().unwrap_or_default();
                                    if let Some(link) = links_array
                                        .iter_mut()
                                        .find(|link| link[0].as_i64() == Some(external_id))
                                    {
                                        if let Some(entries) = link.as_array_mut() {
                                            entries[1] = Value::from(source_node);
                                            entries[2] = Value::from(from_slot);
                                        }
                                    }
                                }
                                break;
                            }
                        }
                    }
                }
            }
        }

        nodes_to_remove.push(node_id);
        new_nodes.extend(expand_batch);
    }

    if nodes_to_remove.is_empty() {
        return Ok(graph);
    }
    let kept_nodes: Vec<Value> = nodes_array
        .into_iter()
        .filter(|node| {
            !nodes_to_remove.contains(&node.get("id").and_then(Value::as_i64).unwrap_or_default())
        })
        .collect();
    let kept_links: Vec<Value> = links_array
        .into_iter()
        .filter(|link| !links_to_remove.contains(&link[0].as_i64().unwrap_or_default()))
        .collect();
    if let Some(object) = graph.as_object_mut() {
        let mut nodes_value = kept_nodes;
        nodes_value.extend(new_nodes);
        object.insert("nodes".into(), Value::Array(nodes_value));
        let mut links_value = kept_links;
        links_value.extend(new_links);
        object.insert("links".into(), Value::Array(links_value));
        object.insert("last_node_id".into(), Value::from(next_node_id));
        object.insert("last_link_id".into(), Value::from(next_link_id));
    }
    Ok(graph)
}

/// Normalize a link row (array or dict shape) into its six tuple fields.
fn link_fields(link: &Value) -> Option<(i64, i64, i64, i64, i64, Value)> {
    if let Some(entries) = link.as_array() {
        let first = entries.first()?.as_i64()?;
        let second = entries.get(1)?.as_i64()?;
        let third = entries.get(2)?.as_i64().unwrap_or(0);
        let fourth = entries.get(3)?.as_i64()?;
        let fifth = entries.get(4)?.as_i64().unwrap_or(0);
        Some((
            first,
            second,
            third,
            fourth,
            fifth,
            entries.get(5).cloned().unwrap_or(Value::from("")),
        ))
    } else if let Some(object) = link.as_object() {
        Some((
            object.get("id")?.as_i64()?,
            object.get("origin_id")?.as_i64()?,
            object
                .get("origin_slot")
                .and_then(Value::as_i64)
                .unwrap_or(0),
            object.get("target_id")?.as_i64()?,
            object
                .get("target_slot")
                .and_then(Value::as_i64)
                .unwrap_or(0),
            object.get("type").cloned().unwrap_or(Value::from("")),
        ))
    } else {
        None
    }
}

/// Convert a ComfyUI UI-format graph (nodes list, links list) into the
/// API format for the /prompt endpoint (py graph_to_api). Widget values map
/// onto unconnected inputs positionally with type validation, links
/// resolve through muted/bypassed/reroute nodes, and UI-only nodes never
/// appear in the output.
pub fn graph_to_api(
    graph: &Value,
    object_info: Option<&Map<String, Value>>,
) -> Result<Value, String> {
    let graph = expand_subgraphs(graph)?;
    let object_info = object_info.map(|info| Value::Object(info.clone()));
    let info_for = |class_type: &str| -> Map<String, Value> {
        object_info
            .as_ref()
            .and_then(|info| info.get(class_type))
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default()
    };

    let nodes_array = graph
        .get("nodes")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let links_array = graph
        .get("links")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    let nodes_by_id: Map<String, Value> = nodes_array
        .iter()
        .map(|node| {
            (
                node.get("id")
                    .and_then(Value::as_i64)
                    .map(|id| id.to_string())
                    .unwrap_or_default(),
                node.clone(),
            )
        })
        .collect();
    let mut from_links: std::collections::BTreeMap<i64, (i64, i64)> = Default::default();
    for link in &links_array {
        if let Some((link_id, from_node, from_slot, ..)) = link_fields(link) {
            from_links.insert(link_id, (from_node, from_slot));
        }
    }

    fn is_skipped_node(node: Option<&Value>) -> bool {
        let Some(node) = node else {
            return true;
        };
        let class_type = node.get("type").and_then(Value::as_str).unwrap_or_default();
        if class_type.is_empty() || matches!(class_type, "Note" | "Reroute" | "MarkdownNote") {
            return true;
        }
        matches!(
            node.get("mode").and_then(Value::as_i64).unwrap_or_default(),
            2 | 4
        )
    }

    // Cycle-safe link resolution through skipped nodes: a skipped node's
    // output slot 0 passes through its input slot 0.
    fn resolve_link(
        link_id: i64,
        links: &std::collections::BTreeMap<i64, (i64, i64)>,
        nodes_by_id: &Map<String, Value>,
        visited: &mut Vec<i64>,
    ) -> Option<(i64, i64)> {
        if visited.contains(&link_id) {
            return None;
        }
        visited.push(link_id);
        let (from_node_id, from_slot) = links.get(&link_id).cloned()?;
        let from_node = nodes_by_id.get(&from_node_id.to_string());
        if !is_skipped_node(from_node) {
            return Some((from_node_id, from_slot));
        }
        if from_slot == 0 {
            let upstream = from_node?
                .get("inputs")
                .and_then(Value::as_array)?
                .first()?
                .get("link")
                .and_then(Value::as_i64)?;
            return resolve_link(upstream, links, nodes_by_id, visited);
        }
        None
    }

    let mut api = Map::new();
    for node in &nodes_array {
        let class_type = node
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned();
        if class_type.is_empty()
            || matches!(class_type.as_str(), "Note" | "Reroute" | "MarkdownNote")
        {
            continue;
        }
        if matches!(
            node.get("mode").and_then(Value::as_i64).unwrap_or_default(),
            2 | 4
        ) {
            continue;
        }
        let node_id = node
            .get("id")
            .and_then(Value::as_i64)
            .map(|id| id.to_string())
            .unwrap_or_default();
        let info = info_for(&class_type);
        if std::env::var("COMFYUI_DBG").is_ok() {
            eprintln!(
                "DBG class={class_type} info_keys={:?} specs={}",
                info.keys().collect::<Vec<_>>(),
                info.get("input").is_some()
            );
        }

        let mut input_specs = Map::new();
        for section in ["required", "optional"] {
            if let Some(entries) = info
                .get("input")
                .and_then(|input| input.get(section))
                .and_then(Value::as_object)
            {
                for (name, spec) in entries {
                    input_specs.insert(name.clone(), spec.clone());
                }
            }
        }

        let order = info.get("input_order").cloned().unwrap_or(Value::Null);
        let mut all_input_names: Vec<String> = Vec::new();
        for section in ["required", "optional"] {
            if let Some(names) = order.get(section).and_then(Value::as_array) {
                for name in names {
                    if let Some(name) = name.as_str() {
                        all_input_names.push(name.to_owned());
                    }
                }
            }
        }
        if all_input_names.is_empty() && !input_specs.is_empty() {
            for section in ["required", "optional"] {
                if let Some(entries) = info
                    .get("input")
                    .and_then(|input| input.get(section))
                    .and_then(Value::as_object)
                {
                    for name in entries.keys() {
                        all_input_names.push(name.clone());
                    }
                }
            }
        }

        let mut inputs = Map::new();
        let mut connected: Vec<String> = Vec::new();
        for input in node
            .get("inputs")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            let Some(link_id) = input.get("link").and_then(Value::as_i64) else {
                continue;
            };
            if let Some((from_node, from_slot)) =
                resolve_link(link_id, &from_links, &nodes_by_id, &mut Vec::new())
            {
                if let Some(input_name) = input.get("name").and_then(Value::as_str) {
                    inputs.insert(
                        input_name.to_owned(),
                        Value::Array(vec![
                            Value::from(from_node.to_string()),
                            Value::from(from_slot),
                        ]),
                    );
                    connected.push(input_name.to_owned());
                }
            }
        }

        let widgets = node.get("widgets_values").cloned().unwrap_or(Value::Null);
        if std::env::var("COMFYUI_DBG").is_ok() {
            eprintln!(
                "DBG node={node_id} names={all_input_names:?} specs={:?} widgets={widgets} connected={connected:?}",
                input_specs.keys().collect::<Vec<_>>()
            );
        }
        if let Some(widgets) = widgets.as_object() {
            for (name, value) in widgets {
                if !connected.contains(name) {
                    inputs.insert(name.clone(), value.clone());
                }
            }
        } else if let Some(widgets) = widgets.as_array() {
            let mut widget_index = 0usize;
            for name in &all_input_names {
                if connected.contains(name) {
                    continue;
                }
                let input_spec = input_specs.get(name);
                while widget_index < widgets.len() {
                    let value = &widgets[widget_index];
                    widget_index += 1;
                    if value_matches_type(value, input_spec) {
                        inputs.insert(name.clone(), value.clone());
                        break;
                    }
                    // Skip UI-only widget values (seed controls, etc.).
                }
            }
        }

        let title = node
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or(&class_type)
            .to_owned();
        let mut entry = Map::new();
        entry.insert("class_type".into(), Value::from(class_type.clone()));
        entry.insert("inputs".into(), Value::Object(inputs));
        let mut meta = Map::new();
        meta.insert("title".into(), Value::from(title));
        entry.insert("_meta".into(), Value::Object(meta));
        api.insert(node_id, Value::Object(entry));
    }
    Ok(Value::Object(api))
}
