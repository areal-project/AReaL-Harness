use super::*;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Read {
    tool: String,
    args: Value,
}

impl Engine {
    pub(super) async fn run_program_reads(
        self: &Arc<Self>,
        invocation: &extensions::Invocation<'_>,
        allowed: &std::collections::HashSet<String>,
        arguments: Value,
        cancel: &CancellationToken,
        deadline: Instant,
        budget: (&mut usize, &CallBudget),
    ) -> rt::Result<Vec<Value>> {
        let (remaining, calls) = budget;
        let reads: Vec<Read> = serde_json::from_value(arguments).map_err(|_| {
            error(
                rt::ErrorCode::InvalidArgument,
                "readBatch expects [{tool,args}]",
            )
        })?;
        if reads.is_empty() {
            return Err(error(
                rt::ErrorCode::InvalidArgument,
                "readBatch requires at least one read",
            ));
        }
        calls.reserve(reads.len())?;
        let registry = invocation.cell.bindings.read().await.registry.clone();
        let mut groups: Vec<Vec<ToolCall>> = Vec::new();
        let mut previous_parallel = false;
        // 整批先验证，非法尾项不能让前面的 hook 先产生效果；匹配的 hook 前后各有屏障。
        for read in reads {
            let entry = registry
                .get(&read.tool)
                .map_err(|_| error(rt::ErrorCode::InvalidArgument, "unknown readBatch tool"))?;
            if !allowed.contains(&read.tool) || !entry.supports_parallel_reads() {
                let direct_hint = if allowed.contains(&read.tool) {
                    format!("; call await tools.{}(...) directly", read.tool)
                } else {
                    String::new()
                };
                return Err(error(
                    rt::ErrorCode::InvalidArgument,
                    format!(
                        "readBatch accepts only visible parallel file-read tools ({}){direct_hint}",
                        crate::tools::registry::PARALLEL_READ_TOOLS.join(", ")
                    ),
                ));
            }
            entry
                .validate_input(&read.args)
                .map_err(|e| error(rt::ErrorCode::InvalidArgument, e))?;
            let parallel = self.supports_parallel_read_call(&entry);
            if !previous_parallel || !parallel {
                groups.push(Vec::new());
            }
            groups.last_mut().unwrap().push(ToolCall {
                id: id(),
                name: read.tool,
                arguments: read.args.to_string(),
            });
            previous_parallel = parallel;
        }
        let count = groups.iter().map(Vec::len).sum::<usize>();
        let mut results = Vec::with_capacity(count);
        for calls in groups {
            results.extend(
                self.program_read_batch(invocation, cancel, calls, remaining, deadline)
                    .await?,
            );
        }
        Ok(results)
    }
}
