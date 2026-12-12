// An MCP server publishes JSON Schema, not a Standard Schema validator.
// Keep compiled schemas scoped to the exact document. Connections may reuse
// the same $id for incompatible tools, and a refreshed catalog must supersede it.
const validators = new WeakMap<
  object,
  (value: unknown) => { valid: boolean }
>();

export async function validateJsonValue(
  schema: Record<string, unknown>,
  value: unknown,
): Promise<void> {
  const invalid = () =>
    new Error("Tool value does not match the declared JSON schema");
  // The empty object contract is common on the local broker hot path.
  if (
    schema.type === "object" &&
    Object.keys(schema).every((k) => k === "type" || k === "properties") &&
    (schema.properties === undefined ||
      (schema.properties !== null &&
        typeof schema.properties === "object" &&
        !Array.isArray(schema.properties) &&
        !Object.keys(schema.properties).length))
  ) {
    if (value === null || typeof value !== "object" || Array.isArray(value))
      throw invalid();
    return;
  }
  let check = validators.get(schema);
  if (!check) {
    // The SDK validator is synchronous. Do not interpret a Promise as a pass.
    if ("$async" in schema) throw invalid();
    const { AjvJsonSchemaValidator } =
      await import("@modelcontextprotocol/sdk/validation/ajv");
    try {
      check = new AjvJsonSchemaValidator().getValidator(schema);
      validators.set(schema, check);
    } catch {
      throw new Error("Invalid tool JSON schema");
    }
  }
  if (!check(value).valid) throw invalid();
}
