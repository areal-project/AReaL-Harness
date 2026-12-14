import { mount } from "nsh";
import { Button } from "nsh-longbridge";
import { MarkdownDocument, SessionBridge } from "areal-nsh-native";

export function samples() {
  const pick = async (): Promise<string[] | null | undefined> => SessionBridge.pickFiles();
  return {
    button: <Button variant="outline">Save</Button>,
    pick,
    document: new MarkdownDocument().update("**text**"),
  };
}

mount(() => samples().button);
