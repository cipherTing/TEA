import type { ImageContent, TextContent } from "@modelcontextprotocol/server";

export { type AppInfo, filterAppsByQuery } from "./app-info.js";
export type { ImageContent };

export type ToolContentBlock = TextContent | ImageContent;

export type ToolCallResult = {
  content: ToolContentBlock[];
  isError?: boolean;
};

export function okReply(text: string): ToolCallResult {
  return {
    content: [{ type: "text", text }],
  };
}

export function errorReply(message: string): ToolCallResult {
  return {
    content: [{ type: "text", text: message }],
    isError: true,
  };
}
