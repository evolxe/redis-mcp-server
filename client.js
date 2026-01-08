import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const transport = new StreamableHTTPClientTransport(new URL("http://localhost:8080/mcp"));

const client = new Client({ name: "schema2redis-client", version: "1.0.0" });

await client.connect(transport);

// 1) Register a JSON Schema (example: patient)
const patientSchema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  type: "object",
  additionalProperties: true,
  properties: {
    patientId: { type: "string" },
    age: { type: "integer", minimum: 0 },
    conditions: { type: "array", items: { type: "string" } },
  },
  required: ["patientId"],
};

console.log(
  await client.callTool({
    name: "register_schema",
    arguments: { name: "patient", version: "v1", schema: patientSchema },
  })
);

// 2) Upsert ANY JSON payload
console.log(
  await client.callTool({
    name: "upsert_record",
    arguments: {
      schemaName: "patient",
      version: "v1",
      id: "p-1001",
      data: { patientId: "p-1001", age: 42, conditions: ["htn"], extra: { nested: true } },
      validate: true,
      ttlSeconds: 3600,
    },
  })
);

// 3) Get it back
console.log(
  await client.callTool({
    name: "get_record",
    arguments: { schemaName: "patient", version: "v1", id: "p-1001" },
  })
);

// 4) Scan ids
console.log(
  await client.callTool({
    name: "scan_records",
    arguments: { schemaName: "patient", version: "v1", cursor: "0", count: 100 },
  })
);

// Clean up: close the client connection gracefully before exiting
await client.close();
process.exit(0);


