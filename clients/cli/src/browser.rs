use anyhow::{Result, ensure};
use clap::{Args, Subcommand};
use serde_json::{Value, json};
use std::path::PathBuf;

#[derive(Args)]
pub struct Options {
    #[command(subcommand)]
    command: Browser,
}
#[derive(Subcommand)]
enum Browser {
    /// 管理此用户共享的浏览器运行时。
    Runtime {
        #[command(subcommand)]
        action: Action,
    },
}
#[derive(Subcommand)]
enum Action {
    Status,
    Install {
        #[arg(long)]
        mirror: Option<String>,
    },
    Import {
        #[arg(long)]
        archive: PathBuf,
        #[arg(long)]
        descriptor: PathBuf,
    },
    Cancel {
        #[arg(long)]
        operation_id: uuid::Uuid,
    },
    Prune,
}
impl Options {
    fn request(self) -> Result<(&'static str, Value)> {
        let Browser::Runtime { action } = self.command;
        let mut params = json!({"commandId":uuid::Uuid::new_v4().to_string(),"userIntent":true});
        let method = match action {
            Action::Status => return Ok(("browser.runtime.status", json!({}))),
            Action::Install { mirror } => {
                if let Some(base) = mirror {
                    let url = reqwest::Url::parse(&base)?;
                    ensure!(
                        url.scheme() == "https"
                            && url.username().is_empty()
                            && url.password().is_none()
                            && url.query().is_none()
                            && url.fragment().is_none(),
                        "Expected an HTTPS mirror directory without credentials, query or fragment"
                    );
                    params["mirror"] = json!(base);
                }
                "browser.runtime.install"
            }
            Action::Import {
                archive,
                descriptor,
            } => {
                params["archive"] = json!(std::path::absolute(archive)?);
                params["descriptor"] = json!(std::path::absolute(descriptor)?);
                "browser.runtime.import"
            }
            Action::Cancel { operation_id } => {
                params["operationId"] = json!(operation_id.to_string());
                "browser.runtime.cancel"
            }
            Action::Prune => "browser.runtime.prune",
        };
        Ok((method, params))
    }
}
pub async fn execute(options: Options) -> Result<()> {
    let (method, params) = options.request()?;
    let host = areal_host::Client::connect_or_start().await?;
    let mut status = host.browser_runtime(method, params).await?;
    if matches!(method, "browser.runtime.install" | "browser.runtime.import") {
        let operation = status["operationId"].clone();
        while !operation.is_null() && status["operationId"] == operation {
            tokio::time::sleep(std::time::Duration::from_millis(500)).await;
            status = host
                .browser_runtime("browser.runtime.status", json!({}))
                .await?;
        }
        ensure!(
            status["phase"] == "ready",
            "Browser runtime unavailable ({})",
            status["reason"].as_str().unwrap_or("unknown")
        );
    }
    println!("{}", serde_json::to_string_pretty(&status)?);
    Ok(())
}

#[cfg(test)]
mod tests {
    use crate::{Command, MultitoolCli};
    use clap::Parser;
    #[test]
    fn browser_runtime_commands_are_explicit() {
        for args in [
            "status",
            "install",
            "install --mirror https://example.org/cache",
            "import --archive a.zip --descriptor d.json",
            "prune",
            "cancel --operation-id 01234567-89ab-cdef-0123-456789abcdef",
        ] {
            let cli = MultitoolCli::try_parse_from(
                ["areal", "browser", "runtime"]
                    .into_iter()
                    .chain(args.split_whitespace()),
            )
            .unwrap();
            let Some(Command::Browser(opts)) = cli.command else {
                panic!()
            };
            let (method, p) = opts.request().unwrap();
            assert_eq!(
                method,
                format!(
                    "browser.runtime.{}",
                    args.split_whitespace().next().unwrap()
                )
            );
            assert_eq!(p["userIntent"] == true, args != "status");
            assert_eq!(p.get("commandId").is_some(), args != "status");
            if method.ends_with("import") {
                assert!(p["archive"].as_str().unwrap().starts_with('/'))
            }
        }
        assert!(
            MultitoolCli::try_parse_from([
                "areal",
                "browser",
                "runtime",
                "import",
                "--archive",
                "file"
            ])
            .is_err()
        );
    }
}
