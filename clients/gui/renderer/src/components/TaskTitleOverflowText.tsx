import { TaskTitleOverflowText as View } from "@areal/harness-ui/compositions";
import type { ComponentProps } from "react";
import { useReducedMotion } from "../settings/applicationPreferences.js";
export function TaskTitleOverflowText(props: ComponentProps<typeof View>) {
  const reducedMotion = useReducedMotion();
  return <View reducedMotion={reducedMotion} {...props} />;
}
