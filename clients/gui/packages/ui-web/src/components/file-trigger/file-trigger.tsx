import { useRef, type ComponentProps } from "react";
import { Button } from "../button/button.js";

type Props = Pick<
  ComponentProps<"input">,
  "accept" | "capture" | "multiple" | "disabled" | "onChange" | "name" | "aria-label"
> &
  ({ children: string; ref?: never } | { children?: never; ref: React.Ref<HTMLInputElement> });

// 跨工具栏入口由调用方的可访问按钮持有 ref，独立入口在这里配对按钮与选择器。
export function FileTrigger({ children, ref, ...props }: Props) {
  const local = useRef<HTMLInputElement>(null);
  return (
    <>
      {children && (
        <Button
          size="sm"
          variant="outline"
          disabled={props.disabled}
          onClick={() => local.current?.click()}
        >
          {children}
        </Button>
      )}
      <input {...props} type="file" hidden ref={ref ?? local} />
    </>
  );
}
