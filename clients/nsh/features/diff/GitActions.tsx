import { signal, View, Scroll } from "nsh";
import {
    Button,
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
    Input,
    Select,
} from "nsh-longbridge";
import { tr } from "../../shared/i18n";
import type { GitState, GitWrite } from "./workspace";

export function GitActions(props: {
    state: GitState;
    busy: boolean;
    message: string;
    setMessage: (message: string) => void;
    run: (action: GitWrite) => void;
}) {
    const dialog = signal<"commit" | "push" | null>(null);
    const state = props.state;
    const remote = signal(state.remotes.includes("origin") ? "origin" : (state.remotes[0] ?? ""));
    const branch = signal(state.branch);
    return (
        <View>
            <Scroll horizontal>
                <View
                    style={{
                        paddingHorizontal: 8,
                        paddingVertical: 4,
                        flexDirection: "row",
                        gap: 4,
                    }}
                >
                    <Button
                        size="xs"
                        variant="outline"
                        testID="review.git.stage"
                        disabled={props.busy || !state.unstaged.length}
                        onPress={() => props.run({ operation: "gitStage" })}
                    >
                        {tr("Stage all")}
                    </Button>
                    <Button
                        size="xs"
                        variant="outline"
                        testID="review.git.unstage"
                        disabled={props.busy || !state.staged.length}
                        onPress={() => props.run({ operation: "gitUnstage" })}
                    >
                        {tr("Unstage all")}
                    </Button>
                    <Button
                        size="xs"
                        variant="outline"
                        testID="review.git.commit"
                        disabled={props.busy || !state.staged.length}
                        onPress={() => dialog.set("commit")}
                    >
                        {tr("Commit")}
                    </Button>
                    <Button
                        size="xs"
                        variant="outline"
                        testID="review.git.push"
                        disabled={
                            props.busy || !state.branch || !state.head || !state.remotes.length
                        }
                        onPress={() => dialog.set("push")}
                    >
                        {tr("Push")}
                    </Button>
                </View>
            </Scroll>
            {() => {
                const mode = dialog();
                if (!mode) return null;
                const title = mode === "commit" ? tr("Commit") : tr("Push");
                return (
                    <Dialog
                        open
                        onOpenChange={(e) => {
                            if (!e.open) dialog.set(null);
                        }}
                    >
                        <DialogContent>
                            <DialogHeader>
                                <DialogTitle>{title}</DialogTitle>
                                <DialogDescription>
                                    {mode === "commit"
                                        ? tr("Commit all staged changes in {0}", state.root)
                                        : tr(
                                              "Push {0} at {1}",
                                              state.branch,
                                              state.head.slice(0, 8),
                                          )}
                                </DialogDescription>
                            </DialogHeader>
                            {mode === "commit" ? (
                                <Input
                                    size="sm"
                                    testID="review.git.message"
                                    accessibilityLabel={tr("Commit message")}
                                    placeholder={tr("Commit message")}
                                    value={props.message}
                                    onChange={(e) => props.setMessage(e.value)}
                                />
                            ) : (
                                <View style={{ gap: 8 }}>
                                    <Select
                                        size="sm"
                                        accessibilityLabel={tr("Remote")}
                                        items={state.remotes.map((value) => ({
                                            value,
                                            title: value,
                                        }))}
                                        value={remote()}
                                        onChange={(e) => remote.set(e.value ?? "")}
                                    />
                                    <Input
                                        size="sm"
                                        testID="review.git.branch"
                                        accessibilityLabel={tr("Target branch")}
                                        value={branch()}
                                        onChange={(e) => branch.set(e.value)}
                                    />
                                </View>
                            )}
                            <DialogFooter>
                                <Button
                                    size="sm"
                                    variant="outline"
                                    onPress={() => dialog.set(null)}
                                >
                                    {tr("Cancel")}
                                </Button>
                                <Button
                                    testID="review.git.confirm"
                                    size="sm"
                                    disabled={
                                        props.busy ||
                                        (mode === "commit"
                                            ? !props.message.trim()
                                            : !remote() || !branch().trim())
                                    }
                                    onPress={() => {
                                        dialog.set(null);
                                        props.run(
                                            mode === "commit"
                                                ? {
                                                      operation: "gitCommit",
                                                      message: props.message.trim(),
                                                  }
                                                : {
                                                      operation: "gitPush",
                                                      remote: remote(),
                                                      targetBranch: branch().trim(),
                                                  },
                                        );
                                    }}
                                >
                                    {title}
                                </Button>
                            </DialogFooter>
                        </DialogContent>
                    </Dialog>
                );
            }}
        </View>
    );
}
