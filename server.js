import { createServer } from "node:http";
import crypto from "node:crypto";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

import { z } from "zod";
import { createClient } from "redis";
import Ajv from "ajv";
import stableStringify from "json-stable-stringify";

// -------------------- Redis --------------------
const redisUrl = process.env.REDIS_URL ?? "redis://localhost:6379";
const redis = createClient({ url: redisUrl });
redis.on("error", (err) => console.error("Redis error:", err));
await redis.connect();

// RedisJSON commands (node-redis supports raw commands via sendCommand)
async function jsonSet(key, path, value) {
  // RedisJSON expects the value as a JSON string in the command
  return redis.sendCommand(["JSON.SET", key, path, JSON.stringify(value)]);
}
async function jsonGet(key, path = "$") {
  const res = await redis.sendCommand(["JSON.GET", key, path]);
  return res ? JSON.parse(res) : null;
}

// -------------------- JSON Schema validation (optional) --------------------
const ajv = new Ajv({ allErrors: true, strict: false });
const validatorCache = new Map(); // schemaId -> validateFn

function sha256(text) {
  return crypto.createHash("sha256").update(text).digest("hex");
}

function makeSchemaId(schemaObj) {
  // Stable stringify ensures the same schema produces the same id
  const canon = stableStringify(schemaObj);
  return sha256(canon);
}

async function getSchemaIdByName(schemaName, version = "v1") {
  return redis.get(`schema:name:${schemaName}:${version}`);
}

async function loadSchema(schemaId) {
  const doc = await jsonGet(`schema:${schemaId}`, "$");
  // RedisJSON JSON.GET at "$" returns an array of matches
  return Array.isArray(doc) ? doc[0] : doc;
}

function getValidator(schemaId, schemaObj) {
  if (validatorCache.has(schemaId)) return validatorCache.get(schemaId);
  // Remove $schema field if present (Ajv doesn't need it and can cause issues)
  const schemaForValidation = { ...schemaObj };
  delete schemaForValidation.$schema;
  const validate = ajv.compile(schemaForValidation);
  validatorCache.set(schemaId, validate);
  return validate;
}

// -------------------- MCP server --------------------
function createSchema2RedisServer() {
  const server = new McpServer({ name: "schema2redis", version: "1.0.0" });

  // Tool 1: register_schema
  server.registerTool(
    "register_schema",
    {
      title: "Register JSON Schema",
      description:
        "Registers a JSON Schema under a schema name and version.\n\nExample:\n- name: 'patient'\n- version: 'v1'\n- schema: a JSON Schema object (2020-12 recommended).",
      inputSchema: {
        name: z.string().min(1),
        version: z.string().min(1).default("v1"),
        schema: z.any(), // JSON Schema object
      },
    },
    async (args) => {
      const name = args?.name;
      const version = args?.version ?? "v1";
      const schemaObj = args?.schema;

      if (!name || !schemaObj) {
        return { content: [{ type: "text", text: "Missing name or schema." }] };
      }

      const schemaId = makeSchemaId(schemaObj);

      const schemaDoc = {
        schemaId,
        name,
        version,
        schema: schemaObj,
        createdAt: new Date().toISOString(),
      };

      // Save schema JSON
      await jsonSet(`schema:${schemaId}`, "$", schemaDoc);

      // Map name/version -> schemaId
      await redis.set(`schema:name:${name}:${version}`, schemaId);

      // Clear any cached validator for this schemaId (if re-registering)
      validatorCache.delete(schemaId);

      return {
        content: [
          {
            type: "text",
            text: `Registered schema '${name}' (${version}) as schemaId=${schemaId.slice(0, 12)}...`,
          },
        ],
        structuredContent: { schemaId, name, version },
      };
    }
  );

  // Tool 2: upsert_record
  server.registerTool(
    "upsert_record",
    {
      title: "Upsert record into Redis",
      description:
        "Stores ANY JSON payload under a schema name + record id.\n\nOptions:\n- validate: if true, validates data against the registered JSON Schema.\n- ttlSeconds: optional key expiry.\n\nRecord is stored as: { _meta: {...}, data: <your payload> }",
      inputSchema: {
        schemaName: z.string().min(1),
        version: z.string().min(1).default("v1"),
        id: z.string().min(1),
        data: z.any(), // any JSON
        validate: z.boolean().optional().default(true),
        ttlSeconds: z.number().int().positive().optional(),
      },
    },
    async (args) => {
      const schemaName = args?.schemaName;
      const version = args?.version ?? "v1";
      const id = args?.id;
      const data = args?.data;
      const doValidate = args?.validate ?? true;
      const ttlSeconds = args?.ttlSeconds;

      if (!schemaName || !id) {
        return { content: [{ type: "text", text: "Missing schemaName or id." }] };
      }

      const schemaId = await getSchemaIdByName(schemaName, version);
      if (!schemaId) {
        return {
          content: [
            {
              type: "text",
              text: `Schema not found: '${schemaName}' (${version}). Call register_schema first.`,
            },
          ],
        };
      }

      if (doValidate) {
        const schemaDoc = await loadSchema(schemaId);
        if (!schemaDoc?.schema) {
          return {
            content: [{ type: "text", text: `Schema doc missing for schemaId=${schemaId}` }],
          };
        }
        const validateFn = getValidator(schemaId, schemaDoc.schema);
        const ok = validateFn(data);
        if (!ok) {
          return {
            content: [
              {
                type: "text",
                text: `Validation failed: ${JSON.stringify(validateFn.errors, null, 2)}`,
              },
            ],
            structuredContent: { errors: validateFn.errors ?? [] },
          };
        }
      }

      const recordKey = `data:${schemaId}:${id}`;
      const now = new Date().toISOString();

      const storedDoc = {
        _meta: {
          schemaName,
          version,
          schemaId,
          id,
          updatedAt: now,
        },
        data,
      };

      // Create/replace the whole document at root "$"
      // (RedisJSON requires root path for new keys)
      await jsonSet(recordKey, "$", storedDoc);

      if (ttlSeconds) {
        await redis.expire(recordKey, ttlSeconds);
      }

      return {
        content: [{ type: "text", text: `Upserted record ${id} into ${recordKey}` }],
        structuredContent: { key: recordKey, _meta: storedDoc._meta },
      };
    }
  );

  // Tool 3: get_record
  server.registerTool(
    "get_record",
    {
      title: "Get record from Redis",
      description: "Fetches a stored record by schemaName + version + id.",
      inputSchema: {
        schemaName: z.string().min(1),
        version: z.string().min(1).default("v1"),
        id: z.string().min(1),
      },
    },
    async (args) => {
      const schemaName = args?.schemaName;
      const version = args?.version ?? "v1";
      const id = args?.id;

      const schemaId = await getSchemaIdByName(schemaName, version);
      if (!schemaId) {
        return {
          content: [{ type: "text", text: `Schema not found: '${schemaName}' (${version})` }],
        };
      }

      const key = `data:${schemaId}:${id}`;
      const doc = await jsonGet(key, "$");
      const record = Array.isArray(doc) ? doc[0] : doc;

      if (!record) {
        return { content: [{ type: "text", text: `Not found: ${key}` }] };
      }

      return {
        content: [{ type: "text", text: `Fetched ${key}` }],
        structuredContent: record,
      };
    }
  );

  // Tool 4: scan_records (debug-friendly)
  server.registerTool(
    "scan_records",
    {
      title: "Scan record keys",
      description:
        "Scans keys for a schema (debug/ops). Returns ids by scanning data:{schemaId}:*.\nNot a query engine. Use indexing/search if you need real querying.",
      inputSchema: {
        schemaName: z.string().min(1),
        version: z.string().min(1).default("v1"),
        cursor: z.string().optional().default("0"),
        count: z.number().int().positive().optional().default(50),
      },
    },
    async (args) => {
      const schemaName = args?.schemaName;
      const version = args?.version ?? "v1";
      const cursor = args?.cursor ?? "0";
      const count = args?.count ?? 50;

      const schemaId = await getSchemaIdByName(schemaName, version);
      if (!schemaId) {
        return {
          content: [{ type: "text", text: `Schema not found: '${schemaName}' (${version})` }],
        };
      }

      const match = `data:${schemaId}:*`;
      const result = await redis.scan(cursor, { MATCH: match, COUNT: count });
      
      // Handle different return formats from redis.scan
      // redis@4.x returns: { cursor: string, keys: string[] }
      // Older versions return: [cursor, keys]
      let nextCursor, keys;
      if (result && typeof result === 'object' && !Array.isArray(result)) {
        // redis@4.x format: { cursor, keys }
        nextCursor = String(result.cursor ?? cursor);
        keys = Array.isArray(result.keys) ? result.keys : [];
      } else if (Array.isArray(result)) {
        // Older format: [cursor, keys]
        [nextCursor, keys] = result;
        nextCursor = String(nextCursor ?? cursor);
        keys = Array.isArray(keys) ? keys : [];
      } else {
        nextCursor = String(cursor);
        keys = [];
      }

      // Extract ids from keys (remove schema prefix: data:{schemaId}:)
      const ids = keys.map((k) => {
        const parts = k.split(":");
        // Skip 'data' and schemaId, join the rest as the id
        return parts.slice(2).join(":");
      });

      return {
        content: [{ type: "text", text: `Scan cursor=${cursor} -> ${nextCursor}, ${ids.length} ids` }],
        structuredContent: { nextCursor, ids },
      };
    }
  );

  return server;
}

// -------------------- HTTP Transport wiring (Streamable HTTP) --------------------
// Streamable HTTP is the modern remote-friendly transport
const mcpServer = createSchema2RedisServer();

const httpServer = createServer(async (req, res) => {
  if (!req.url) return;

  // Basic routing: only handle /mcp
  if (!req.url.startsWith("/mcp")) {
    res.writeHead(404).end("Not found");
    return;
  }

  // Optional hardening: in browser deployments, validate Origin header
  // per MCP transport guidance

  let transport = httpServer._transport;

  if (req.method === "POST") {
    if (!transport) {
      transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
      httpServer._transport = transport;
      await mcpServer.connect(transport);
    }
    await transport.handleRequest(req, res);
    return;
  }

  if (req.method === "GET" || req.method === "DELETE") {
    if (!transport) {
      res.writeHead(400).end("No active MCP transport session");
      return;
    }
    await transport.handleRequest(req, res);
    return;
  }

  res.writeHead(405).end("Method not allowed");
});

const port = Number(process.env.PORT ?? 8080);
httpServer.listen(port, () => {
  console.log(`schema2redis MCP server listening on http://localhost:${port}/mcp`);
});

// Handle server errors gracefully
httpServer.on("error", (err) => {
  if (err.code === "EADDRINUSE") {
    console.error(`\nError: Port ${port} is already in use.`);
    console.error(`To free the port, run: npm run stop`);
    console.error(`Or find and kill the process using: netstat -ano | findstr :${port}\n`);
    process.exit(1);
  } else {
    console.error("Server error:", err);
    process.exit(1);
  }
});


