use serde_json::Value;

fn expand(node: &mut Value, defs: &Value) {
    if let Some(key) = node["$ref"]
        .as_str()
        .and_then(|r| r.strip_prefix("#/$defs/"))
    {
        assert!(key.starts_with("Swarm"));
        *node = defs[key].clone();
    }
    match node {
        Value::Object(obj) => {
            obj.remove("examples");
            for child in obj.values_mut() {
                expand(child, defs);
            }
        }
        Value::Array(items) => {
            for item in items {
                expand(item, defs)
            }
        }
        _ => {}
    }
}
fn main() {
    println!("cargo:rerun-if-env-changed=AREAL_DEFAULT_BOT_GATEWAY_URL");
    // 只嵌入 Swarm 参数和工具定义，避免打包完整桌面协议或向模型发送悬空引用。
    let path = "../../schemas/areal-host-protocol-v1.json";
    println!("cargo:rerun-if-changed={path}");
    let protocol: Value = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
    let defs = &protocol["$defs"];
    let mut schemas = serde_json::json!({});
    for (name, def) in defs.as_object().unwrap() {
        if name == "SwarmToolsV1" || (name.starts_with("Swarm") && name.ends_with("Params")) {
            let mut schema = def.clone();
            expand(&mut schema, defs);
            schemas[name] = schema;
        }
    }
    std::fs::write(
        std::path::PathBuf::from(std::env::var_os("OUT_DIR").unwrap()).join("swarm.rs"),
        format!("{:?}", schemas.to_string()),
    )
    .unwrap();
}
