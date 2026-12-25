//! 定时任务只连接当前 Host，绝不启动服务或在离线时打开数据库。
use anyhow::{Context, Result, ensure};
use areal_host::Client;
use clap::{Args, Subcommand};
use serde_json::{Value, json};
use std::path::PathBuf;

#[derive(Args)]
pub struct Options {
    #[arg(long, global = true)]
    json: bool,
    #[command(subcommand)]
    command: Command,
}
#[derive(Args)]
struct Control {
    task_id: String,
    #[arg(long)]
    expected_revision: u64,
    #[arg(long)]
    request_id: Option<String>,
}
#[derive(Subcommand)]
enum Command {
    List,
    Show {
        task_id: String,
    },
    Create {
        #[arg(long, required_unless_present = "global", conflicts_with = "global")]
        project: Option<String>,
        #[arg(long)]
        global: bool,
        #[arg(long)]
        title: String,
        #[arg(long)]
        objective: String,
        #[arg(long)]
        schedule_file: PathBuf,
        #[arg(long)]
        request_id: Option<String>,
    },
    Edit {
        #[command(flatten)]
        control: Control,
        #[arg(long)]
        title: String,
        #[arg(long)]
        objective: String,
        #[arg(long)]
        schedule_file: Option<PathBuf>,
    },
    Pause(Control),
    Resume(Control),
    Run(Control),
    Delete(Control),
    Stop {
        #[command(flatten)]
        control: Control,
        #[arg(long)]
        expected_run_id: String,
    },
    Receipt {
        #[arg(long)]
        method: String,
        request_id: String,
    },
}
fn request(value: Option<String>) -> String {
    value.unwrap_or_else(|| uuid::Uuid::new_v4().to_string())
}
fn control(c: Control) -> Value {
    json!({"taskId":c.task_id,"expectedRevision":c.expected_revision,"requestId":request(c.request_id)})
}
fn schedule(path: PathBuf) -> Result<Value> {
    let bytes = std::fs::read(path)?;
    ensure!(bytes.len() <= 65536, "schedule exceeds 64 KiB");
    Ok(serde_json::from_slice(&bytes)?)
}
pub async fn execute(options: Options) -> Result<()> {
    let client = Client::connect().await.context("HOST_OFFLINE")?;
    let (method, p) = match options.command {
        Command::List => ("list", json!({})),
        Command::Show { task_id } => ("read", json!({"taskId":task_id})),
        Command::Receipt { method, request_id } => {
            ("receipt", json!({"method":method,"requestId":request_id}))
        }
        Command::Create {
            project,
            global,
            title,
            objective,
            schedule_file,
            request_id,
        } => {
            let mut p = json!({"requestId":request(request_id),"expectedRevision":0,"scopeKind":if global{"global_internal"}else{"project"},"title":title,"objective":objective,"schedule":schedule(schedule_file)?});
            if let Some(project) = project {
                let path = std::fs::canonicalize(&project).ok();
                let mut ids = client
                    .status()
                    .await?
                    .projects
                    .into_iter()
                    .map(|s| s.registration)
                    .filter(|r| r.project_id == project || Some(&r.workspace) == path.as_ref());
                let id = ids.next().context("unknown project")?.project_id;
                ensure!(ids.next().is_none(), "ambiguous project path");
                p["projectId"] = json!(id);
            }
            ("create", p)
        }
        Command::Edit {
            control: c,
            title,
            objective,
            schedule_file,
        } => {
            let mut p = control(c);
            p["title"] = json!(title);
            p["objective"] = json!(objective);
            if let Some(file) = schedule_file {
                p["schedule"] = schedule(file)?;
            }
            ("edit", p)
        }
        Command::Run(c) => ("runNow", control(c)),
        Command::Pause(c) => ("pause", control(c)),
        Command::Resume(c) => ("resume", control(c)),
        Command::Delete(c) => ("delete", control(c)),
        Command::Stop {
            control: c,
            expected_run_id,
        } => {
            let mut p = control(c);
            p["expectedRunId"] = json!(expected_run_id);
            ("stop", p)
        }
    };
    if let Some(id) = p["requestId"].as_str() {
        eprintln!("requestId {id}");
    }
    let result = client.schedule(&format!("schedules.{method}"), p).await?;
    if options.json {
        println!("{result}")
    } else {
        println!("{}", serde_json::to_string_pretty(&result)?)
    }
    ensure!(result["status"] != "rejected", "{}", result["error"]);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::Parser;
    #[derive(Parser)]
    struct Schedule {
        #[command(flatten)]
        args: Options,
    }
    #[test]
    fn schedule_requires_one_scope_and_explicit_control_identity() {
        let parse = |s: &str| Schedule::try_parse_from(s.split_whitespace());
        let args = "schedule create --title greeting --objective hello --schedule-file plan";
        assert!(parse(args).is_err());
        assert!(parse(&format!("{args} --global --project p")).is_err());
        for scope in ["--global", "--project p"] {
            assert!(parse(&format!("{args} {scope} --json")).unwrap().args.json);
        }
        for op in ["pause", "resume", "run", "delete"] {
            assert!(parse(&format!("schedule {op} task")).is_err());
            assert!(parse(&format!("schedule {op} task --expected-revision 1")).is_ok());
        }
        assert!(parse("schedule stop task --expected-revision 1").is_err());
        assert!(parse("schedule stop task --expected-revision 1 --expected-run-id run").is_ok());
    }
}
