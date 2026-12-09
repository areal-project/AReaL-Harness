import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";
import { CommandDetails } from "./command-details.js";

describe("CommandDetails controlled expansion contract", () => {
  it("defaults to collapsed command text when expanded is omitted and honors controlled expanded=true", () => {
    const uncontrolled = renderToStaticMarkup(
      <CommandDetails
        heading="运行命令"
        status="已完成"
        command="pnpm --dir clients/gui run typecheck"
        output="ok"
        placeholder=""
        raw={null}
      />,
    );
    expect(uncontrolled).toContain('aria-expanded="false"');
    expect(uncontrolled).toContain("command-input-clamped");

    const controlledExpanded = renderToStaticMarkup(
      <CommandDetails
        heading="运行命令"
        status="已完成"
        command="pnpm --dir clients/gui run typecheck"
        output="ok"
        placeholder=""
        raw={null}
        expanded
      />,
    );
    expect(controlledExpanded).toContain('aria-expanded="true"');
    expect(controlledExpanded).not.toContain("command-input-clamped");
  });
});
