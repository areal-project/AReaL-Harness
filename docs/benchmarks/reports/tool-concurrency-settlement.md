**中文** | [English](tool-concurrency-settlement.en.md)

# 工具并发、死锁与回执：修复验收

基线是 `main` / `v0.1.24` 的 `ad7fdbb8f`，被测实现是 `6a914bcda`。在 macOS arm64 上，配置宽度为 4 的程序批读同时出现 4 个原生文件读取进程，Runtime 的实际执行计数也到达 4。另一个故障注入中，文件已写入但原成功响应一直被扣到 Core 终态；父子仍为 UNKNOWN，后续写没有执行。这是两项独立的验收条件。

## 原五项争议

| 问题 | 源码路径与验收结果 |
| --- | --- |
| 单任务 FIFO 死锁属于哪个版本？ | 在基线，[tools/program/js.rs:88](https://github.com/areal-project/AReaL-Harness/blob/ad7fdbb8f81c83b59b31525f57280f857a5c8df9/core/engine/src/tools/program/js.rs#L88) 的同步通道只阻塞专属 QuickJS 线程；[tools/program.rs:417](https://github.com/areal-project/AReaL-Harness/blob/ad7fdbb8f81c83b59b31525f57280f857a5c8df9/core/engine/src/tools/program.rs#L417) 等单个子调用，[tools.rs:861](https://github.com/areal-project/AReaL-Harness/blob/ad7fdbb8f81c83b59b31525f57280f857a5c8df9/core/engine/src/tools.rs#L861) 将子工作登记在独立任务上。基线 [tools/scheduling.rs:117](https://github.com/areal-project/AReaL-Harness/blob/ad7fdbb8f81c83b59b31525f57280f857a5c8df9/core/engine/src/tools/scheduling.rs#L117) 的集合只等待结果接收端。所指的 `finish_nested_tool` / `StartingChild` 锁环不在该基线；缺少中间版本和原始 attempt，不能断言它出现在哪次提交，更不能据此解释某道题超时。 |
| 普通根会话的读写屏障在哪里？ | 根工具确实可以同时持工作区读锁；这把锁管理共享作者的租约。一个模型回复中的写由[顶层分组](../../../core/engine/src/generation.rs#L1361)排在旧读结算后。普通 JS 调用同步返回；显式 `readBatch` 在[整批校验](../../../core/engine/src/tools/program/batch.rs#L39)后进入同一[读取窗口](../../../core/engine/src/tools/scheduling.rs#L151)。门控用例扣住最后一读、再扣住写回执：两次各自的后继都没有进入执行端。不同根 Turn 或已经返回 running 的命令没有跨工具事务；写文件仍须校验相应版本。 |
| 超时会不会抹掉 UNKNOWN？ | [子调用结算](../../../core/engine/src/tools/composition.rs#L140)等待原调用返回并核算字节。未发送、纯读取消和有副作用但响应丢失分别结算。相同的扣回执方式：读得到 Cancelled、父预算失败；已落盘的单写与批写首叶均保留 UNKNOWN，批次尾项 NOT_RUN。命令 B 超时后，用 A 的原进程句柄仍读到退出码 0；单独取消 `read_process` 也未杀 A。 |
| 未 await、共享预算、历史顺序怎么办？ | [JS 桥](../../../core/engine/src/tools/program/js.rs#L88)保留同步返回对象；调用一旦准入，父须先收齐，脚本返回后不再补派微任务。普通 `Promise.all` 不增加原生并发。批读在准入时预留额度，结算时按实际字节退还；余额只够一份就逐一执行。先持久化意图再发 ready；子任务可倒序完成，历史和返回数组仍按输入顺序。见[读写屏障、补位、未决与预算用例](../../../core/engine/tests/tool_scheduling.rs#L1423)。 |
| 同参失败和命令首等是否真有收益？ | 基线在启用重复失败上限后把读宽降到 1，不是全局通道死锁。修复后同工具、同 JSON 参数先等前一份回执，门限边缘不预派尾项；不同参数可以重叠。门限 2 时四次相同失败命令只实际写了两个标记，父子均为 Failed。默认非 PTY 首等仍是 120 秒；输出关闭会提前返回。基线同一条约 35 秒静默命令：默认一次得到终态，30 秒方案多一次读取，两个 Turn 分别约 35.425 秒、35.410 秒。 |

## 另外确认并修复的问题

- **两处锁顺序问题。** 归档过去持生命周期门等 `SessionEnd` 的工作区读锁，而工作组快照持工作区写锁等生命周期门。现在[归档](../../../core/engine/src/desktop/retention.rs#L44)只冻结原 Thread，门外执行 hook。另一处是共享作者升级与[受管进程启动](../../../core/engine/src/desktop/processes.rs#L196)以相反顺序等工作区和 Thread 资源；[叶子准入](../../../core/engine/src/tools/admission.rs#L61)改用独立租约切换门。交错测试覆盖正常推进、原 Thread 冻结及无关 Thread 可用。
- **两层等待挤占执行容量。** 等人工审批不再占 Core 执行许可；4 个审批未处理时，独立免审读取已能完成。Runtime [联合授予路径与祖先执行容量](../../../runtime/supervisor/src/lib.rs#L1481)：同一路径已有一个作者和三个排队者时，无关路径仍能读取；取消三个等待者不影响原作者。可能互为别名的路径仍排队；相同的保守冲突键不再被误当成同组写入的重入许可。
- **交接后的迟到写入。** [委派子 Turn 的异步 hook](../../../core/engine/src/plugin_hooks/execution.rs#L197)登记在原 Turn；确认收尾才报告工作区已释放。丢失 hook 进程的启动回执会保留 UNKNOWN、阻止交接。共享作者在等待模型时可让出满足条件的租约；工作树无法建立可靠版本时，先保持稳定作者身份、要求模型取得新观察，再受理新的写决策。
- **已确认结果被覆盖，以及服务退出不彻底。** 工具有了确定回执后，后置 hook 日志满不会把原成功改成 UNKNOWN；派发会停止。[服务停机](../../../core/app-server/src/lib.rs#L292)跟踪已升级的 WebSocket。带已认证连接关停后能以同一 Store 重开；已受理请求卡住时有界返回清理未确认。

## 执行过的验证

| 验证层 | 实际结果 |
| --- | --- |
| Rust 套件 | Core Engine + app-server 的原生特征分组 1,090 通过、0 失败、21 个默认忽略；Runtime + supervisor 74 通过；项目服务单测 27 通过。五包一次合并构建曾因磁盘不足在链接时中止，未计入通过数。 |
| 真实多进程 | 另显式运行上述忽略项中的 4 个 Native Workgroup 用例，4/4 通过。32 个 worker 必须都到达同一屏障才能继续；核对 32 个独立 Runtime epoch、32 份落盘文件、最终校验及已记录命令 PID 均退出。这一组用脚本模型。 |
| 真实模型任务 | [仓内公开题 python-fix-001](../../../tests/perf/cases/python-fix-001/prompt.md)，通过 `areal exec` 和 Native Runtime，连接真实模型（medium）。本提交一次执行 34.53 秒、4 轮，未改可见测试，独立 grader 2/2。过程有一次程序及命令失败，随后修复成功。不同开发构建在同题的尝试不算独立样本。 |
| 隔离 Host 与 CLI | 客户端返回与原 Thread 的 Core 历史一致，Turn 完成，Host、模型和服务均确认退出。固定本提交的三个二进制后，完整 doctor 仍缺当前 Renderer 构建回执；冻结依赖安装和另取已有发布产物均在本机网络期限内没有完成，不计为 GUI 构建验收。 |

[机器可读的验收摘录](tool-concurrency-settlement.json)包含产物 SHA-256、各分组计数、扣回执实验、进程取消、原生并发峰值和单题计量。较早一次候选构建的故障注入在业务断言结束后启动器退出 1，原因未定位；同一二进制两次复核及本提交的对应烟测退出 0。

复核入口：`cargo test --locked -p areal-engine --features native-tests --test tool_scheduling`、`cargo test --locked -p areal-runtime-supervisor -p areal-runtime --features native-tests`。四个多进程用例见 [Workgroup 测试](../../../core/engine/tests/workgroup.rs#L1778)；运行它们须指向同版 Native Runtime、文件助手与受管 shell。

默认读取宽度仍为 1；需要部署显式选择 `{"policy":{"parallelReadCalls":4}}`。冻结的插件 hooks、有限预算，以及缺少隔离只读子域的可写 Runtime 仍可能限制实际并发，见 [Core 契约](../../api/core.md#工具并发与执行进度)和 [Runtime 契约](../../api/runtime.md)。本次没有历史超时题的配对重跑、Linux Bubblewrap 或发布包的端到端验收；这些数据不能给出全局加速倍率，也不是对所有调度交错的数学证明。
