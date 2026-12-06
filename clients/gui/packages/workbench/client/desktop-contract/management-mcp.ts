import { ContentBlockSchema } from "@modelcontextprotocol/core";
export type McpContentBlock = ReturnType<typeof ContentBlockSchema.parse>;

export function isMcpContentBlock(value: unknown): value is McpContentBlock {
  return ContentBlockSchema.safeParse(value).success;
}
