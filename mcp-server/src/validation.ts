import { getToolDefinition } from "./tool-definitions.ts";

interface PropertySchema {
  type?: string;
  enum?: readonly unknown[];
  minimum?: number;
  maximum?: number;
  maxItems?: number;
  items?: { type?: string; enum?: readonly unknown[] };
}

function asPropertySchema(value: unknown): PropertySchema {
  if (!value || typeof value !== "object") return {};
  return value as PropertySchema;
}

export function validateToolArguments(
  name: string,
  rawArgs: unknown,
): Record<string, unknown> {
  const definition = getToolDefinition(name);
  if (!definition) {
    throw new Error(`Unknown tool: ${name}`);
  }

  let args: unknown = rawArgs;
  if (args === undefined || args === null) args = {};
  if (typeof args !== "object" || Array.isArray(args)) {
    throw new Error("'arguments' must be an object.");
  }
  const record = args as Record<string, unknown>;

  const schema = definition.inputSchema;
  const properties =
    schema.properties && typeof schema.properties === "object"
      ? (schema.properties as Record<string, unknown>)
      : {};
  const required = Array.isArray(schema.required)
    ? (schema.required as string[])
    : [];

  for (const key of required) {
    if (!(key in record) || record[key] === undefined) {
      throw new Error(`'${key}' is required.`);
    }
  }

  for (const [key, rawSchema] of Object.entries(properties)) {
    if (!(key in record) || record[key] === undefined) continue;
    const value = record[key];
    const prop = asPropertySchema(rawSchema);
    const isRequired = required.includes(key);

    if (prop.type === "string") {
      if (typeof value !== "string") {
        throw new Error(`'${key}' must be a string.`);
      }
      if (isRequired && !value.trim()) {
        throw new Error(`'${key}' must be a non-empty string.`);
      }
    } else if (prop.type === "boolean") {
      if (typeof value !== "boolean") {
        throw new Error(`'${key}' must be a boolean.`);
      }
    } else if (prop.type === "integer") {
      if (
        typeof value !== "number" ||
        !Number.isInteger(value) ||
        !Number.isSafeInteger(value)
      ) {
        throw new Error(`'${key}' must be an integer.`);
      }
      const minimum = typeof prop.minimum === "number" ? prop.minimum : undefined;
      if (minimum !== undefined && value < minimum) {
        throw new Error(`'${key}' must be >= ${minimum}.`);
      }
      const maximum = typeof prop.maximum === "number" ? prop.maximum : undefined;
      if (maximum !== undefined && key === "max_wake_rounds" && value > maximum) {
        throw new Error(`'${key}' must be <= ${maximum}.`);
      }
    } else if (prop.type === "object") {
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new Error(`'${key}' must be an object.`);
      }
    } else if (prop.type === "array") {
      if (!Array.isArray(value)) {
        throw new Error(`'${key}' must be an array.`);
      }
      if (isRequired && value.length === 0) {
        throw new Error(`'${key}' must be a non-empty array.`);
      }
      if (prop.maxItems !== undefined && value.length > prop.maxItems) {
        throw new Error(`'${key}' accepts at most ${prop.maxItems} items.`);
      }
      if (name === "StartBatch" && key === "tasks") {
        for (const [index, task] of value.entries()) {
          if (!task || typeof task !== "object" || Array.isArray(task) ||
              typeof task.prompt !== "string" || !task.prompt.trim()) {
            throw new Error(`tasks[${index}] must be an object with a non-empty prompt.`);
          }
        }
      }
      if (prop.items?.type === "string") {
        for (const item of value) {
          if (
            typeof item !== "string" ||
            (!item.trim() && name !== "CancelTask" && key !== "context_files")
          ) {
            throw new Error(`'${key}' must be an array of non-empty strings.`);
          }
          if (Array.isArray(prop.items.enum) && !prop.items.enum.includes(item)) {
            throw new Error(
              `Invalid ${key} item '${item}'. Expected one of: ${prop.items.enum.join(", ")}.`,
            );
          }
        }
      }
    }

    if (Array.isArray(prop.enum) && !prop.enum.includes(value)) {
      throw new Error(
        `Invalid ${key} '${String(value)}'. Expected one of: ${prop.enum.join(", ")}.`,
      );
    }
  }

  if ((name === "CollabBus" && record.action === "post") || name === "app_collab_post") {
    for (const key of ["to", "body"]) {
      if (typeof record[key] !== "string" || !record[key].trim()) {
        throw new Error(`'${key}' is required for post.`);
      }
    }
  }
  return record;
}
