/**
 * The OpenAPI 3.1 document served at `GET /openapi.json`.
 *
 * It is kept in memory rather than read from `specs/` because the mock is meant
 * to be startable from a clean checkout with no profiler run behind it, and
 * because Task 17 snapshots this exact response. Every `$ref` is local: the
 * shared parser rejects external refs by name, so a split document would break
 * the profiler rather than merely inconvenience it.
 *
 * A fresh object is built per call so a consumer that mutates the result cannot
 * poison the next request.
 */
export function openapiDoc(): Record<string, unknown> {
  return {
    openapi: "3.1.0",
    info: {
      title: "Orders & Refunds Mock",
      version: "1.0.0",
      description:
        "In-memory orders and refunds target for the A2UI demo. All state is lost on restart.",
    },
    servers: [{ url: "http://localhost:8090" }],
    paths: {
      "/orders": {
        get: {
          operationId: "ListOrders",
          summary: "List orders",
          description:
            "Returns the seeded orders, newest first. Optionally filtered by lifecycle status and capped by limit.",
          parameters: [
            {
              name: "status",
              in: "query",
              required: false,
              description: "Keep only orders in this lifecycle state.",
              schema: { type: "string", enum: ["pending", "shipped", "delivered", "cancelled"] },
            },
            {
              name: "limit",
              in: "query",
              required: false,
              description: "Maximum number of orders to return.",
              schema: { type: "integer", minimum: 1, maximum: 100 },
            },
          ],
          responses: {
            "200": {
              description: "The matching orders.",
              content: {
                "application/json": {
                  schema: { type: "array", items: { $ref: "#/components/schemas/Order" } },
                },
              },
            },
            "400": {
              description: "A query parameter is malformed.",
              content: {
                "application/json": { schema: { $ref: "#/components/schemas/Error" } },
              },
            },
          },
        },
      },
      "/orders/{id}": {
        parameters: [
          {
            name: "id",
            in: "path",
            required: true,
            description: "Order identifier, for example o-delivered.",
            schema: { type: "string" },
          },
        ],
        get: {
          operationId: "GetOrder",
          summary: "Get one order",
          description: "Returns a single order and its current strong ETag.",
          responses: {
            "200": {
              description: "The order.",
              content: {
                "application/json": { schema: { $ref: "#/components/schemas/Order" } },
              },
            },
            "404": {
              description: "No order with that id.",
              content: {
                "application/json": { schema: { $ref: "#/components/schemas/Error" } },
              },
            },
          },
        },
        patch: {
          operationId: "UpdateOrder",
          summary: "Update an order",
          description:
            "Changes an order's status or note. Conditional: the current ETag must be sent in If-Match, otherwise the write is refused.",
          parameters: [
            {
              name: "If-Match",
              in: "header",
              required: true,
              description: "The ETag from the last read of this order.",
              schema: { type: "string" },
            },
          ],
          requestBody: {
            required: true,
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/UpdateOrderRequest" } },
            },
          },
          responses: {
            "200": {
              description: "The updated order with its new ETag.",
              content: {
                "application/json": { schema: { $ref: "#/components/schemas/Order" } },
              },
            },
            "400": {
              description: "The body names an unknown field or an invalid status.",
              content: {
                "application/json": { schema: { $ref: "#/components/schemas/Error" } },
              },
            },
            "404": {
              description: "No order with that id.",
              content: {
                "application/json": { schema: { $ref: "#/components/schemas/Error" } },
              },
            },
            "409": {
              description: "If-Match does not match the order's current ETag.",
              content: {
                "application/json": { schema: { $ref: "#/components/schemas/Error" } },
              },
            },
            "428": {
              description: "If-Match is missing.",
              content: {
                "application/json": { schema: { $ref: "#/components/schemas/Error" } },
              },
            },
          },
        },
      },
      "/refunds": {
        post: {
          operationId: "CreateRefund",
          summary: "Refund a delivered order",
          description:
            "Creates a refund for a delivered order that has none yet. The refund currency always comes from the order; currency and customer_id, when sent, are checked against the order and never trusted blindly.",
          requestBody: {
            required: true,
            content: {
              "application/json": { schema: { $ref: "#/components/schemas/RefundRequest" } },
            },
          },
          responses: {
            "201": {
              description: "The created refund.",
              content: {
                "application/json": { schema: { $ref: "#/components/schemas/Refund" } },
              },
            },
            "400": {
              description: "A required field is missing or has the wrong type.",
              content: {
                "application/json": { schema: { $ref: "#/components/schemas/Error" } },
              },
            },
            "404": {
              description: "No order with that id.",
              content: {
                "application/json": { schema: { $ref: "#/components/schemas/Error" } },
              },
            },
            "422": {
              description: "A refund rule rejected the request; one entry per failed field.",
              content: {
                "application/json": { schema: { $ref: "#/components/schemas/ValidationErrors" } },
              },
            },
          },
        },
        get: {
          operationId: "ListRefunds",
          summary: "List refunds",
          description: "Returns every refund, optionally only those of one order.",
          parameters: [
            {
              name: "orderId",
              in: "query",
              required: false,
              description: "Keep only refunds of this order.",
              schema: { type: "string" },
            },
          ],
          responses: {
            "200": {
              description: "The matching refunds.",
              content: {
                "application/json": {
                  schema: { type: "array", items: { $ref: "#/components/schemas/Refund" } },
                },
              },
            },
          },
        },
      },
      "/health": {
        get: {
          operationId: "Health",
          summary: "Liveness probe",
          description: "Reports that the mock is up. It carries no version or dependency status.",
          responses: {
            "200": {
              description: "The service is up.",
              content: {
                "application/json": { schema: { $ref: "#/components/schemas/Health" } },
              },
            },
          },
        },
      },
    },
    components: {
      schemas: {
        LineItem: {
          type: "object",
          required: ["sku", "title", "qty", "price"],
          properties: {
            sku: { type: "string" },
            title: { type: "string" },
            qty: { type: "integer", minimum: 1 },
            price: { type: "number" },
          },
        },
        Order: {
          type: "object",
          required: [
            "id",
            "number",
            "status",
            "total",
            "currency",
            "customer_id",
            "line_items",
            "created_at",
            "etag",
            "refund_id",
          ],
          properties: {
            id: { type: "string" },
            number: { type: "string" },
            status: { type: "string", enum: ["pending", "shipped", "delivered", "cancelled"] },
            total: { type: "number" },
            currency: { type: "string" },
            customer_id: { type: "string" },
            line_items: { type: "array", items: { $ref: "#/components/schemas/LineItem" } },
            created_at: { type: "string", format: "date-time" },
            etag: { type: "string" },
            refund_id: { type: ["string", "null"] },
            note: { type: "string" },
          },
        },
        Refund: {
          type: "object",
          required: ["id", "order_id", "amount", "currency", "reason", "created_at", "status"],
          properties: {
            id: { type: "string" },
            order_id: { type: "string" },
            amount: { type: "number" },
            currency: { type: "string" },
            reason: { type: "string" },
            created_at: { type: "string", format: "date-time" },
            status: { type: "string", enum: ["succeeded"] },
          },
        },
        RefundRequest: {
          type: "object",
          required: ["orderId", "amount"],
          properties: {
            orderId: { type: "string" },
            amount: { type: "number" },
            currency: {
              type: "string",
              description: "Optional. Must equal the order's currency when sent.",
            },
            customer_id: {
              type: "string",
              description: "Optional. Must equal the order's customer_id when sent.",
            },
            reason: { type: "string" },
          },
        },
        UpdateOrderRequest: {
          type: "object",
          required: [],
          properties: {
            status: { type: "string", enum: ["pending", "shipped", "delivered", "cancelled"] },
            note: { type: "string" },
          },
        },
        Health: {
          type: "object",
          required: ["status"],
          properties: { status: { type: "string", enum: ["ok"] } },
        },
        Error: {
          type: "object",
          required: ["error"],
          properties: { error: { type: "string" } },
        },
        ValidationErrors: {
          type: "object",
          required: ["errors"],
          properties: {
            errors: {
              type: "array",
              items: {
                type: "object",
                required: ["field", "message"],
                properties: {
                  field: { type: "string" },
                  message: { type: "string" },
                },
              },
            },
          },
        },
      },
    },
  };
}
