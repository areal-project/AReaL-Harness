import { mount } from "nsh";
import { Window } from "nsh/desktop";
import { NativeTasksWorkspace } from "../features/tasks";
import { createTasksParityFixture } from "../tests/visual/tasksParityFixtures";

// V2 汇总页使用空项目标识。另走逐项目目录，覆盖有暂停标记但列表为空的分支。
const fixture = createTasksParityFixture({ empty: true });
mount(() => (
    <Window id="main" title="Paused project">
        <NativeTasksWorkspace
            host={fixture.host}
            projects={[{ ...fixture.projects[0], scheduleActivationSuppressed: true }]}
            locale="en"
            chrome={{ sidebarVisible: true, headerPaddingLeft: 16, onBackToChat: () => {} }}
            navigation={{
                allocateNavEpoch: () => 1,
                getCurrentNavEpoch: () => 1,
                getLiveServiceGeneration: () => null,
                openResolvedThread: async () => false,
            }}
        />
    </Window>
));
