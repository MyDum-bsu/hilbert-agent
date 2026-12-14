import { jsonSchema } from "ai";
import { extractJsonSchema, validateToolInput } from "./tool-broker.ts";

export { defineTool, isDisabledToolSentinel } from "./definitions.ts";
export { extractJsonSchema as serializeInputSchema } from "./tool-broker.ts";

function toolSchema(schema: unknown) {
  return jsonSchema(extractJsonSchema(schema), {
    async validate(input: unknown) {
      try {
        return {
          success: true as const,
          value: await validateToolInput(schema, input),
        };
      } catch (error) {
        return {
          success: false as const,
          error:
            error instanceof Error ? error : new Error("Invalid tool value"),
        };
      }
    },
  });
}

export { toolSchema as toInputSchema, toolSchema as toOutputSchema };

export type {
  DisabledToolSentinel,
  SessionContext,
  ToolContext,
  ToolDefinition,
} from "./types.ts";
