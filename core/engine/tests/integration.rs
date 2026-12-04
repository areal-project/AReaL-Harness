// 合并后的集成测试单入口，避免 50+ 个测试文件各自重复链接一次二进制。
// 新增 tests/<name>.rs 时请同步在此注册 `mod <name>;`（Makefile 单独点名的目标在 Cargo.toml 中保留）。

#[path = "../src/plugin_hooks/output.rs"]
mod plugin_hook_output_src;
#[path = "support/solve_only_http.rs"]
mod solve_only_http;

mod admission_guards;
mod async_agents;
mod catalog_observation;
mod child_completion;
mod child_completion_http;
mod codex_plugins;
mod context;
mod context_calibration;
mod context_preflight;
mod context_usage;
mod conversation_references;
mod development_service;
mod exact_interrupt;
mod failure_recovery;
mod fault_isolation;
mod git_guidance;
mod goal_report_phase;
mod goal_unknown_recovery;
mod goals;
mod historical_plugin_fields;
mod http_model;
mod lifecycle;
mod mcp_tool_search;
mod message_phase;
mod model_input_budget;
mod model_load;
mod model_reload;
mod model_timeouts;
mod native_artifacts;
mod operation_composition;
mod outcomes;
mod plugin_configuration;
mod plugin_hook_output;
mod plugin_mcp_import;
mod plugin_mcp_runtime;
mod plugin_refresh;
mod plugin_templates;
mod process_settlement;
mod queue_transfer;
mod reasoning;
mod recovery;
mod recovery_contract;
mod responses_fidelity;
mod result_retrieval;
mod session_name;
mod skill_loading;
mod skills;
mod task_ledger;
mod task_modes;
mod tool_scheduling;
mod tools;
mod truncated_usage;
