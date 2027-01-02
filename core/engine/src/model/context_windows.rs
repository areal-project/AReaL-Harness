// API 总窗口；输入预算仍需扣除输出预留。来源见 docs/guides/configuration.md。
const CONTEXT_WINDOWS: &[(&str, usize)] = &[
    ("gpt-6.3-astra", 272_000),
    ("gpt-6.2-sol", 1_050_000),
    ("gpt-6.2-terra", 1_050_000),
    ("gpt-6.2-astra", 450_000),
    ("gpt-6.2-luna", 1_050_000),
    ("gpt-6.1-sol", 1_050_000),
    ("gpt-6.1-terra", 1_050_000),
    ("gpt-6-sol", 1_050_000),
    ("gpt-6-astra", 1_050_000),
    ("gpt-6-luna", 1_050_000),
    ("gpt-5.6-sol", 1_050_000),
    ("gpt-5.6", 1_050_000),
    ("gpt-5.6-terra", 1_050_000),
    ("gpt-5.6-luna", 1_050_000),
    ("gpt-5.4", 1_050_000),
    ("gpt-5.4-pro", 1_050_000),
    ("gpt-5.4-mini", 400_000),
    ("gpt-5.4-nano", 400_000),
    ("gpt-5.3-codex", 400_000),
    ("claude-fable-5-1", 1_000_000),
    ("claude-fable-5", 1_000_000),
    ("claude-mythos-5-1", 1_000_000),
    ("claude-mythos-5", 1_000_000),
    ("claude-mythos-preview", 1_000_000),
    ("claude-opus-5-5", 1_000_000),
    ("claude-opus-5", 1_000_000),
    ("claude-opus-4-8", 1_000_000),
    ("claude-opus-4-7", 1_000_000),
    ("claude-opus-4-6", 1_000_000),
    ("claude-sonnet-5-5", 1_000_000),
    ("claude-sonnet-5", 1_000_000),
    ("claude-sonnet-4-6", 1_000_000),
    ("claude-haiku-5-5", 1_000_000),
    ("deepseek-flash", 1_000_000),
    ("deepseek-v4-pro", 1_000_000),
    ("deepseek-v4-flash", 1_000_000),
    ("deepseek-v4-flash-vision-exp", 1_000_000),
    ("qwen3.8-max", 1_000_000),
    ("qwen3.8-flash", 1_000_000),
    ("qwen3.8-27b", 262_144),
    ("qwen38-27b-flywheel", 262_144),
    ("qwen-3.8-27b-flywheel", 262_144),
    ("areal_qwen38_27b_flywheel", 262_144),
    ("qwen3.7-max", 1_000_000),
    ("qwen3.7-plus", 1_000_000),
    ("qwen3.7-flash", 1_000_000),
    ("qwen-plus", 1_000_000),
    ("qwen3.6-plus", 1_000_000),
    ("qwen3.6-plus-2026-04-02", 1_000_000),
    ("kimi-k3", 1_048_576),
    ("kimi-k3.1-pro", 1_048_576),
    ("kimi-k3.1-pro-highspeed", 1_048_576),
    ("kimi-k2.5", 262_144),
    ("kimi-k2.6", 262_144),
    ("kimi-k2-0905-preview", 262_144),
    ("kimi-k2-turbo-preview", 262_144),
    ("glm-5", 200_000),
    ("glm-5.1", 200_000),
    ("gemini-2.5-flash", 1_048_576),
    ("gemini-2.5-pro", 1_048_576),
    ("MiniMax-M2.5", 204_800),
    ("MiniMax-M2.1", 204_800),
    ("doubao-seed-1-8-251228", 256_000),
    ("openai/gpt-4o-mini", 128_000),
    ("google/gemini-2.5-flash", 1_048_576),
    ("gpt-4o-mini", 128_000),
    ("grok-4.6", 1_000_000),
    ("grok-build-0.1", 256_000),
    ("grok-4.3", 1_000_000),
    ("qwen3.8-omni-flash", 65_536),
    ("qwen3.6-flash", 1_000_000),
    ("qwen3.5-plus", 1_000_000),
    ("qwen3.5-flash", 1_000_000),
    ("qwen3-max", 262_144),
    ("qwen-flash", 1_000_000),
    ("qwen3-vl-plus", 262_144),
];

pub(crate) fn known_context_window(model_id: &str) -> Option<usize> {
    CONTEXT_WINDOWS
        .iter()
        .find_map(|(id, tokens)| (*id == model_id).then_some(*tokens))
}

// 订阅默认与 API 总窗口不同；账号目录有报告时由调用方优先采用。
pub(crate) fn subscription_context_window(model_id: &str) -> Option<usize> {
    match model_id {
        "gpt-6.2-sol" | "gpt-6.2-terra" | "gpt-6.2-astra" | "gpt-6.2-luna" | "gpt-6.1-sol"
        | "gpt-6.1-terra" => Some(500_000),
        "gpt-6.3-astra" | "gpt-6-astra" | "gpt-6-sol" | "gpt-6-luna" | "gpt-5.6-sol"
        | "gpt-5.6-terra" | "gpt-5.6-luna" | "gpt-5.5" | "gpt-5.4" | "gpt-5.4-mini" => {
            Some(272_000)
        }
        "gpt-5.3-codex-spark" => Some(128_000),
        _ => None,
    }
}
