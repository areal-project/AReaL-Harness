use std::path::PathBuf;
/// 仅供离线夹具构造旧版配置，生产入口只使用 Host 路径。
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Ensure {
    profile: PathBuf,
    options: Value,

}


pub(super) fn fixture_options(host:&Host, source:&str, mut options:Value, credentials:Option<std::collections::BTreeMap<String,String>>)->Result<Value>{
    options["binary"]=json!(host.bin.join("areal").canonicalize()?);
    let wb=&host.gateway.workbench;
    wb.set_test_source_and_options(source,options.clone());
    if let Some(values)=credentials { wb.set_test_environment_credentials(source,values); }
    let _=super::provider_config::import_saved_configuration(host,source,&options);
    Ok(options)
}
