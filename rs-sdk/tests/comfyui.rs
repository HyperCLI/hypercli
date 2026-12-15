//! ComfyUI workflow engine tests mirroring py tests/test_graph_to_api.py
//! and tests/test_apply_params.py (the semantics the owner called out):
//! widget-value type validation, the SaveVideo codec/format regression,
//! missing-input_order fallback, node skipping, seed/param application, and
//! subgraph expansion.

use hypercli_sdk::{
    apply_graph_modes, apply_params, expand_subgraphs, find_node, graph_to_api, value_matches_type,
    ComfyWorkflowParams,
};
use serde_json::{json, Map, Value};

fn object_info() -> Map<String, Value> {
    serde_json::from_value(json!({
        "CLIPTextEncode": {
            "input": {"required": {"clip": ["CLIP"], "text": ["STRING", {"multiline": true}]}, "optional": {}},
            "input_order": {"required": ["clip", "text"], "optional": []},
        },
        "CLIPLoader": {
            "input": {"required": {"clip_name": [["model.safetensors"], {}], "type": [["stable_diffusion", "wan"], {}], "device": [["default", "cpu"], {}]}, "optional": {}},
            "input_order": {"required": ["clip_name", "type", "device"], "optional": []},
        },
        "KSampler": {
            "input": {"required": {
                "model": ["MODEL"], "positive": ["CONDITIONING"], "negative": ["CONDITIONING"],
                "latent_image": ["LATENT"], "seed": ["INT", {"default": 0}], "steps": ["INT", {"default": 20}],
                "cfg": ["FLOAT", {"default": 8.0}], "sampler_name": [["euler", "euler_ancestral", "dpm_2"], {}],
                "scheduler": [["normal", "karras", "simple"], {}], "denoise": ["FLOAT", {"default": 1.0}],
            }, "optional": {}},
            "input_order": {"required": ["model", "positive", "negative", "latent_image", "seed", "steps", "cfg", "sampler_name", "scheduler", "denoise"], "optional": []},
        },
        "KSamplerAdvanced": {
            "input": {"required": {
                "model": ["MODEL"], "positive": ["CONDITIONING"], "negative": ["CONDITIONING"],
                "latent_image": ["LATENT"], "add_noise": [["enable", "disable"], {}],
                "seed": ["INT", {"default": 0}],
                "control_after_generate": [["fixed", "increment", "decrement", "randomize"], {}],
                "steps": ["INT", {"default": 20}], "cfg": ["FLOAT", {"default": 8.0}],
                "sampler_name": [["euler"], {}], "scheduler": [["normal"], {}],
                "start_at_step": ["INT", {}], "end_at_step": ["INT", {}],
                "return_with_leftover_noise": [["disable"], {}],
            }, "optional": {}},
            "input_order": {"required": ["model", "positive", "negative", "latent_image", "add_noise", "seed", "control_after_generate", "steps", "cfg", "sampler_name", "scheduler", "start_at_step", "end_at_step", "return_with_leftover_noise"], "optional": []},
        },
        "EmptySD3LatentImage": {
            "input": {"required": {"width": ["INT", {"default": 1024}], "height": ["INT", {"default": 1024}], "length": ["INT", {"default": 1}], "batch_size": ["INT", {"default": 1}]}, "optional": {}},
            "input_order": {"required": ["width", "height", "length", "batch_size"], "optional": []},
        },
        "SaveImage": {
            "input": {"required": {"images": ["IMAGE"], "filename_prefix": ["STRING", {}]}, "optional": {}},
            "input_order": {"required": ["images", "filename_prefix"], "optional": []},
        },
        "CreateVideo": {
            "input": {"required": {"images": ["IMAGE"], "frame_rate": ["FLOAT", {}]}, "optional": {"audio": ["AUDIO"]}},
            "input_order": {"required": ["images", "frame_rate"], "optional": ["audio"]},
        },
        "SaveVideo": {
            "input": {"required": {
                "video": ["VIDEO"], "filename_prefix": ["STRING", {}],
                "codec": [["auto", "h264", "h265"], {}], "format": [["auto", "mp4", "webm"], {}],
            }, "optional": {}},
            "input_order": {"required": ["video", "filename_prefix", "codec", "format"], "optional": []},
        },
        "Note": {"input": {"required": {}, "optional": {}}},
        "UNETLoader": {
            "input": {"required": {"unet_name": [["model.safetensors"], {}], "weight_dtype": [["default", "fp8_e4m3fn"], {}]}, "optional": {}},
            "input_order": {"required": ["unet_name", "weight_dtype"], "optional": []},
        },
        "EmptyHunyuanLatentVideo": {
            "input": {"required": {"width": ["INT", {"default": 640}], "height": ["INT", {"default": 640}], "length": ["INT", {"default": 81}], "batch_size": ["INT", {"default": 1}]}, "optional": {}},
            "input_order": {"required": ["width", "height", "length", "batch_size"], "optional": []},
        },
    }))
    .unwrap()
}

#[test]
fn value_type_validation_matrix() {
    // STRING / INT / FLOAT / BOOLEAN checks.
    assert!(value_matches_type(
        &json!("text"),
        Some(&json!(["STRING", {"multiline": true}]))
    ));
    assert!(!value_matches_type(&json!(7), Some(&json!(["STRING"]))));
    assert!(value_matches_type(
        &json!(7),
        Some(&json!(["INT", {"default": 0}]))
    ));
    assert!(
        value_matches_type(&json!(7.5), Some(&json!(["INT"]))),
        "ts accepts floats for INT fields"
    );
    assert!(!value_matches_type(&json!(true), Some(&json!(["INT"]))));
    assert!(value_matches_type(
        &json!(7.5),
        Some(&json!(["FLOAT", {"default": 1.0}]))
    ));
    assert!(value_matches_type(&json!(true), Some(&json!(["BOOLEAN"]))));
    assert!(!value_matches_type(&json!("on"), Some(&json!(["BOOLEAN"]))));
    // Legacy enum: exact match first, then any-string fallback.
    assert!(value_matches_type(
        &json!("h264"),
        Some(&json!([["auto", "h264", "h265"], {}]))
    ));
    assert!(
        value_matches_type(&json!("vp9"), Some(&json!([["auto", "h264", "h265"], {}]))),
        "enum values differ across versions; strings are accepted"
    );
    assert!(!value_matches_type(
        &json!(3),
        Some(&json!([["auto", "h264"], {}]))
    ));
    // COMBO: options live in the config.
    let combo = json!(["COMBO", {"options": ["auto", "mp4", "webm"]}]);
    assert!(value_matches_type(&json!("mp4"), Some(&combo)));
    assert!(
        value_matches_type(&json!("mkv"), Some(&combo)),
        "combo strings accepted across versions"
    );
    assert!(!value_matches_type(&json!(4), Some(&combo)));
    // Connection types can never arrive as widgets.
    assert!(!value_matches_type(
        &json!("MODEL"),
        Some(&json!(["MODEL"]))
    ));
    assert!(!value_matches_type(
        &json!(0),
        Some(&json!(["CONDITIONING"]))
    ));
    // Absent specs accept everything.
    assert!(value_matches_type(&json!("anything"), None));
}

#[test]
fn simple_graph_conversion_maps_links_and_widgets() {
    let graph = json!({
        "nodes": [
            {"id": 6, "type": "CLIPTextEncode", "mode": 0,
             "inputs": [{"name": "clip", "link": 77}],
             "widgets_values": ["positive prompt"],
             "title": "Positive"},
            {"id": 15, "type": "EmptySD3LatentImage", "mode": 0,
             "inputs": [], "widgets_values": [1024, 1024, 1, 1]},
            {"id": 31, "type": "Note", "mode": 0, "inputs": [], "widgets_values": ["a note"]},
        ],
        "links": [[77, 6, 0, 31, 0, "CLIP"]],
    });
    let api = graph_to_api(&graph, Some(&object_info())).unwrap();
    // Notes never appear.
    assert!(api.get("31").is_none());
    let encode = &api["6"];
    assert_eq!(encode["class_type"], "CLIPTextEncode");
    assert_eq!(encode["inputs"]["clip"], json!(["6", 0]));
    assert_eq!(encode["inputs"]["text"], "positive prompt");
    assert_eq!(encode["_meta"]["title"], "Positive");
    let latent = &api["15"];
    assert_eq!(latent["inputs"]["width"], 1024);
    assert_eq!(latent["inputs"]["height"], 1024);
    assert_eq!(latent["inputs"]["length"], 1);
    assert_eq!(latent["inputs"]["batch_size"], 1);
}

#[test]
fn skips_muted_and_bypassed_nodes_and_resolves_through_them() {
    let graph = json!({
        "nodes": [
            {"id": 5, "type": "CLIPTextEncode", "mode": 0,
             "inputs": [{"name": "clip", "link": 1}], "widgets_values": ["a"]},
            {"id": 7, "type": "Reroute", "mode": 0,
             "inputs": [{"name": "", "link": 2}], "outputs": []},
            {"id": 9, "type": "CLIPTextEncode", "mode": 2, "inputs": [], "widgets_values": ["muted"]},
            {"id": 11, "type": "CLIPTextEncode", "mode": 4, "inputs": [], "widgets_values": ["bypassed"]},
        ],
        "links": [[1, 7, 0, 5, 0, "CLIP"], [2, 6, 0, 7, 0, "*"]],
    });
    // Node 6 is absent from nodes: resolution through reroute 7 falls to
    // link 2 -> node 6 (not present) -> link dropped, like the py loop guard.
    let api = graph_to_api(&graph, Some(&object_info())).unwrap();
    assert!(api.get("9").is_none(), "muted node skipped");
    assert!(api.get("11").is_none(), "bypassed node skipped");
    assert!(api.get("7").is_none(), "reroute skipped");
    assert!(
        api["5"]["inputs"].get("clip").is_none(),
        "unresolvable link dropped"
    );
}

#[test]
fn save_video_regression_maps_codec_and_format() {
    // The production bug: SaveVideo widgets ["video/ComfyUI", "auto", "auto"]
    // must reach filename_prefix, codec, and format even when the server
    // omits input_order.
    let graph = json!({
        "nodes": [
            {"id": 88, "type": "CreateVideo", "mode": 0, "inputs": [],
             "outputs": [{"name": "VIDEO", "type": "VIDEO", "links": [147]}],
             "widgets_values": [16]},
            {"id": 80, "type": "SaveVideo", "mode": 0,
             "inputs": [{"name": "video", "link": 147}],
             "widgets_values": ["video/ComfyUI", "auto", "auto"]},
        ],
        "links": [[147, 88, 0, 80, 0, "VIDEO"]],
    });
    let mut info = object_info();
    // No input_order: fallback to required-then-optional spec keys.
    for key in ["SaveVideo", "CreateVideo"] {
        if let Some(node) = info.get_mut(key).and_then(Value::as_object_mut) {
            node.remove("input_order");
        }
    }
    let api = graph_to_api(&graph, Some(&info)).unwrap();
    let inputs = &api["80"]["inputs"];
    assert_eq!(inputs["codec"], "auto");
    assert_eq!(inputs["format"], "auto");
    assert_eq!(inputs["video"], json!(["88", 0]));

    // With input_order and custom values (py
    // test_save_video_with_custom_values): video connected; widget order is
    // filename_prefix, format, codec.
    let custom_info: Map<String, Value> = serde_json::from_value(json!({
        "SaveVideo": {
            "input": {"required": {
                "video": ["VIDEO", {"tooltip": "The video to save."}],
                "filename_prefix": ["STRING", {"default": "video/ComfyUI"}],
                "format": ["COMBO", {"default": "auto", "options": ["auto", "mp4"]}],
                "codec": ["COMBO", {"default": "auto", "options": ["auto", "h264"]}],
            }, "optional": {}},
            "input_order": {"required": ["video", "filename_prefix", "format", "codec"], "optional": []},
        },
        "CreateVideo": {
            "input": {"required": {"images": ["IMAGE"], "frame_rate": ["FLOAT", {}]}, "optional": {}},
            "input_order": {"required": ["images", "frame_rate"], "optional": []},
        },
    }))
    .unwrap();
    let graph = json!({
        "nodes": [
            {"id": 2, "type": "CreateVideo", "mode": 0, "inputs": [],
             "outputs": [{"name": "VIDEO", "type": "VIDEO", "links": [1]}],
             "widgets_values": [24]},
            {"id": 1, "type": "SaveVideo", "mode": 0,
             "inputs": [{"name": "video", "link": 1}],
             "widgets_values": ["my_video", "mp4", "h264"]},
        ],
        "links": [[1, 2, 0, 1, 0, "VIDEO"]],
    });
    let api = graph_to_api(&graph, Some(&custom_info)).unwrap();
    let inputs = &api["1"]["inputs"];
    assert_eq!(inputs["filename_prefix"], "my_video");
    assert_eq!(inputs["format"], "mp4");
    assert_eq!(inputs["codec"], "h264");
}

#[test]
fn ksampler_advanced_maps_every_widget() {
    let graph = json!({
        "nodes": [
            {"id": 82, "type": "UNETLoader", "mode": 0, "inputs": [],
             "outputs": [{"name": "MODEL", "type": "MODEL", "links": [181]}],
             "widgets_values": ["model.safetensors", "default"]},
            {"id": 89, "type": "CLIPTextEncode", "mode": 0, "inputs": [],
             "outputs": [{"name": "CONDITIONING", "type": "CONDITIONING", "links": [149]}],
             "widgets_values": ["positive"]},
            {"id": 72, "type": "CLIPTextEncode", "mode": 0, "inputs": [],
             "outputs": [{"name": "CONDITIONING", "type": "CONDITIONING", "links": [150]}],
             "widgets_values": ["negative"]},
            {"id": 74, "type": "EmptyHunyuanLatentVideo", "mode": 0, "inputs": [],
             "outputs": [{"name": "LATENT", "type": "LATENT", "links": [151]}],
             "widgets_values": [640, 640, 81, 1]},
            {"id": 81, "type": "KSamplerAdvanced", "mode": 0,
             "inputs": [
                 {"name": "model", "link": 181},
                 {"name": "positive", "link": 149},
                 {"name": "negative", "link": 150},
                 {"name": "latent_image", "link": 151},
             ],
             "widgets_values": [
                 "enable", 392459563371087i64, "randomize", 4, 1,
                 "euler", "simple", 0, 2, "enable",
             ]},
        ],
        "links": [
            [181, 82, 0, 81, 0, "MODEL"],
            [149, 89, 0, 81, 1, "CONDITIONING"],
            [150, 72, 0, 81, 2, "CONDITIONING"],
            [151, 74, 0, 81, 3, "LATENT"],
        ],
    });
    let api = graph_to_api(&graph, Some(&object_info())).unwrap();
    let inputs = &api["81"]["inputs"];
    assert_eq!(inputs["model"], json!(["82", 0]));
    assert_eq!(inputs["add_noise"], "enable");
    assert_eq!(inputs["seed"], 392459563371087u64);
    assert_eq!(inputs["control_after_generate"], "randomize");
    assert_eq!(inputs["steps"], 4);
    assert_eq!(inputs["cfg"], 1);
    assert_eq!(inputs["sampler_name"], "euler");
    assert_eq!(inputs["scheduler"], "simple");
    assert_eq!(inputs["start_at_step"], 0);
    assert_eq!(inputs["end_at_step"], 2);
    assert_eq!(inputs["return_with_leftover_noise"], "enable");
}

fn workflow_fixture() -> Map<String, Value> {
    serde_json::from_value(json!({
        "1": {"class_type": "CLIPTextEncode", "_meta": {"title": "Positive Prompt"},
              "inputs": {"text": "old positive"}},
        "2": {"class_type": "CLIPTextEncode", "_meta": {"title": "Negative Prompt"},
              "inputs": {"text": "old negative"}},
        "3": {"class_type": "EmptySD3LatentImage", "inputs": {"width": 512, "height": 512, "length": 1, "batch_size": 1}},
        "4": {"class_type": "KSampler",
              "inputs": {"seed": 0, "steps": 20, "cfg": 7.0, "sampler_name": "euler", "scheduler": "normal", "denoise": 1.0}},
        "5": {"class_type": "SaveImage", "inputs": {"filename_prefix": "old"}},
    }))
    .unwrap()
}

#[test]
fn apply_params_updates_matching_nodes() {
    let mut workflow = workflow_fixture();
    let nodes_override: Map<String, Value> =
        serde_json::from_value(json!({"5": {"filename_prefix": "custom"}})).unwrap();
    apply_params(
        &mut workflow,
        &ComfyWorkflowParams {
            prompt: Some(&json!("a castle")),
            negative: Some(&json!("blurry")),
            width: Some(&json!(960)),
            height: Some(&json!(540)),
            seed: Some(json!(1234)),
            steps: Some(&json!(28)),
            cfg: Some(&json!(4.5)),
            filename_prefix: Some(&json!("new_prefix")),
            ..Default::default()
        },
    );
    // The nth nodes override applies after the generic pass.
    apply_params(
        &mut workflow,
        &ComfyWorkflowParams {
            nodes: Some(
                &serde_json::from_value::<Map<String, Value>>(json!({
                    "5": {"filename_prefix": "custom"}
                }))
                .unwrap(),
            ),
            ..Default::default()
        },
    );
    let _ = nodes_override;
    assert_eq!(workflow["1"]["inputs"]["text"], "a castle");
    assert_eq!(workflow["2"]["inputs"]["text"], "blurry");
    assert_eq!(workflow["3"]["inputs"]["width"], 960);
    assert_eq!(workflow["3"]["inputs"]["height"], 540);
    assert_eq!(workflow["4"]["inputs"]["seed"], 1234);
    assert_eq!(workflow["4"]["inputs"]["steps"], 28);
    assert_eq!(workflow["4"]["inputs"]["cfg"], 4.5);
    assert_eq!(workflow["5"]["inputs"]["filename_prefix"], "custom");
}

#[test]
fn apply_params_noise_seed_advanced_and_flux_guidance() {
    let mut workflow = serde_json::from_value::<Map<String, Value>>(json!({
        "4": {"class_type": "KSamplerAdvanced", "inputs": {"add_noise": "enable", "steps": 20}},
        "6": {"class_type": "FluxGuidance", "inputs": {"guidance": 3.5}},
    }))
    .unwrap();
    apply_params(
        &mut workflow,
        &ComfyWorkflowParams {
            seed: Some(json!(99)),
            cfg: Some(&json!(10.0)),
            ..Default::default()
        },
    );
    assert_eq!(workflow["4"]["inputs"]["noise_seed"], 99);
    assert_eq!(
        workflow["4"]["inputs"]["cfg"], 10.0,
        "cfg lands on the first sampler type"
    );
    // With no sampler in the workflow, cfg falls through to FluxGuidance.
    let mut flux_only = serde_json::from_value::<Map<String, Value>>(json!({
        "6": {"class_type": "FluxGuidance", "inputs": {"guidance": 3.5}},
    }))
    .unwrap();
    apply_params(
        &mut flux_only,
        &ComfyWorkflowParams {
            cfg: Some(&json!(10.0)),
            ..Default::default()
        },
    );
    assert_eq!(flux_only["6"]["inputs"]["guidance"], 10.0);
}

#[test]
fn graph_modes_enable_and_bypass_nodes() {
    let mut graph = json!({
        "nodes": [
            {"id": 1, "type": "CLIPTextEncode", "mode": 4, "inputs": []},
            {"id": 87, "type": "Note", "mode": 0, "inputs": []},
            {"id": 42, "type": "SaveImage", "mode": 0, "inputs": []},
        ],
    });
    let config: Map<String, Value> = serde_json::from_value(json!({
        "87": {"enabled": true},
        "42": {"mode": 4},
        "1": {"enabled": true},
    }))
    .unwrap();
    apply_graph_modes(&mut graph, &config);
    assert_eq!(graph["nodes"][0]["mode"], 0, "bypassed node enabled");
    assert_eq!(graph["nodes"][1]["mode"], 0);
    assert_eq!(graph["nodes"][2]["mode"], 4);
    // Unknown ids stay untouched.
    let mut graph_copy = graph.clone();
    let unknown: Map<String, Value> = serde_json::from_value(json!({"999": {"mode": 0}})).unwrap();
    apply_graph_modes(&mut graph_copy, &unknown);
    assert_eq!(graph_copy, graph);
}

#[test]
fn subgraph_expansion_rewires_external_links() {
    let graph = json!({
        "definitions": {"subgraphs": [{
            "id": "workflow/subgraph-1",
            "nodes": [
                {"id": 71, "type": "CLIPTextEncode", "mode": 0, "inputs": [{"name": "clip", "link": 200}], "widgets_values": ["inner text"]},
            ],
            "links": [[200, 171, 0, 71, 0, "CLIP"]],
            "inputs": [{"name": "clip_source", "linkIds": [200]}],
            "outputs": [],
        }]},
        "nodes": [
            {"id": 10, "type": "CLIPLoader", "mode": 0, "inputs": [], "widgets_values": ["model.safetensors", "stable_diffusion", "default"],
             "outputs": [{"name": "CLIP", "type": "CLIP", "links": [150]}]},
            {"id": 17, "type": "workflow/subgraph-1", "mode": 0,
             "inputs": [{"name": "clip_source", "link": 150}],
             "outputs": [],
             "properties": {"proxyWidgets": [[71, "text"]]},
             "widgets_values": ["forwarded text"]},
        ],
        "links": [[150, 10, 0, 17, 0, "CLIP"]],
        "last_node_id": 100,
        "last_link_id": 150,
    });
    let expanded = expand_subgraphs(&graph).unwrap();
    // The original graph is untouched.
    assert!(graph["nodes"]
        .as_array()
        .unwrap()
        .iter()
        .any(|node| node["id"] == 17));
    // The group node went away.
    let nodes = expanded["nodes"].as_array().unwrap();
    assert!(
        !nodes.iter().any(|node| node["id"] == 17),
        "group node replaced"
    );
    // The subgraph's inner node exists with a fresh id, forwarded widget.
    let inner = nodes
        .iter()
        .find(|node| node["type"] == "CLIPTextEncode")
        .expect("expanded node present");
    let fresh_id = inner["id"].as_i64().unwrap();
    assert!(fresh_id > 100, "subgraph ids continue after last_node_id");
    assert_eq!(inner["widgets_values"][0], "forwarded text");
    // The external link retargeted onto the expanded node's input slot.
    let link = expanded["links"]
        .as_array()
        .unwrap()
        .iter()
        .find(|link| link[0] == 150)
        .expect("external link kept");
    assert_eq!(link[3], fresh_id);
    assert_eq!(
        expanded["last_node_id"].as_i64().unwrap(),
        102,
        "the counter stays one past the last allocated id"
    );
}

fn workflow_api_fixture() -> Map<String, Value> {
    workflow_fixture()
}

#[test]
fn find_node_matches_class_and_title_case_insensitively() {
    let workflow = workflow_api_fixture();
    let positive = find_node(&workflow, "CLIPTextEncode", Some("positive")).unwrap();
    assert_eq!(positive.0, "1");
    let unlabeled = find_node(&workflow, "CLIPTextEncode", Some("no such title"));
    assert!(unlabeled.is_none());
    let sampler = find_node(&workflow, "KSampler", None).unwrap();
    assert_eq!(sampler.0, "4");
}
