import type { ComponentProps, ReactNode } from "react";

function Workspace(props: Omit<ComponentProps<"section">, "className">) {
  return <section {...props} className="trajectory-pane" />;
}

function Split({ children, inspector }: { children: ReactNode; inspector?: ReactNode }) {
  return (
    <div className="trajectory-split">
      <div className="trajectory-ledger-scroll trajectory-scroll">{children}</div>
      {inspector}
    </div>
  );
}

export const TrajectoryWorkspace = Object.assign(Workspace, { Split });
