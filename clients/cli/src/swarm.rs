use anyhow::{Context, Result, ensure};
use clap::{Args, ValueEnum};
use serde_json::Value;
use std::io::Read;

#[derive(Args)]
pub struct Options {
    #[arg(value_enum)]
    command: Action,
    /// RPC 参数 JSON，省略时从标准输入读取。
    #[arg(long)]
    params: Option<String>,
}
#[derive(Clone, ValueEnum)]
enum Action {
    Open,
    Update,
    Close,
    Read,
    Spawn,
    Send,
    Control,
    Diff,
    Post,
    List,
    Subscribe,
    Unsubscribe,
}
impl Action {
    fn method(&self) -> &'static str {
        match self {
            Self::Open => "swarm.open",
            Self::Update => "swarm.update",
            Self::Close => "swarm.close",
            Self::Read => "swarm.read",
            Self::Spawn => "swarm.member.spawn",
            Self::Send => "swarm.member.send",
            Self::Control => "swarm.member.control",
            Self::Diff => "swarm.member.diff",
            Self::Post => "swarm.board.post",
            Self::List => "swarm.board.list",
            Self::Subscribe => "swarm.subscribe",
            Self::Unsubscribe => "swarm.unsubscribe",
        }
    }
}
pub async fn run(options: Options) -> Result<()> {
    let raw = match options.params {
        Some(v) => v,
        None => {
            let mut input = String::new();
            std::io::stdin()
                .take(1024 * 1024 + 1)
                .read_to_string(&mut input)?;
            input
        }
    };
    ensure!(
        raw.len() <= 1024 * 1024,
        "Swarm request exceeds frame limit"
    );
    let params: Value =
        serde_json::from_str(&raw).context("expected a JSON object on stdin or --params")?;
    ensure!(params.is_object(), "expected a JSON object");
    let client = areal_host::Client::connect().await?;
    let mut sub = client.swarm(options.command.method(), params).await?;
    println!("{}", sub.initial);
    if matches!(options.command, Action::Subscribe) {
        while let Some(event) = sub.next().await? {
            let p = &event["params"];
            ensure!(
                p["subscriptionId"] == sub.initial["subscriptionId"]
                    && p["hostGeneration"] == sub.initial["hostGeneration"]
                    && event["method"] == p["event"],
                "Swarm subscription changed"
            );
            println!("{p}");
            if p["status"] == "closed" {
                break;
            }
        }
    }
    Ok(())
}
