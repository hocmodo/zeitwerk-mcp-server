#!/usr/bin/env node

/**
 * Zeitwerk MCP Server
 * Bridges Claude Code to the Zeitwerk local HTTP API running on 127.0.0.1:27432.
 * Auth token is passed via the TOKEN env var in .mcp.json (kept in sync by Zeitwerk).
 */

const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");
const readline = require("readline");

const ZEITWERK_HOST = "127.0.0.1";
const ZEITWERK_PORT = 27432;

// --- Token ---

function getToken() {
  const token = process.env.TOKEN;
  if (token) return token;
  throw new Error(
    "Zeitwerk token not set. Make sure the Zeitwerk app has been launched at least once."
  );
}

// --- HTTP helper ---

function apiRequest(method, urlPath, body) {
  return new Promise((resolve, reject) => {
    const token = getToken();
    const payload = body ? JSON.stringify(body) : null;
    const options = {
      hostname: ZEITWERK_HOST,
      port: ZEITWERK_PORT,
      path: urlPath,
      method,
      headers: {
        "Authorization": `Bearer ${token}`,
        "Content-Type": "application/json",
        ...(payload ? { "Content-Length": Buffer.byteLength(payload) } : {}),
      },
    };

    const req = http.request(options, (res) => {
      let data = "";
      res.on("data", (chunk) => data += chunk);
      res.on("end", () => {
        try {
          resolve({ status: res.statusCode, body: JSON.parse(data) });
        } catch {
          resolve({ status: res.statusCode, body: data });
        }
      });
    });

    req.on("error", (e) => reject(new Error(`Zeitwerk API error: ${e.message}. Is Zeitwerk running?`)));
    if (payload) req.write(payload);
    req.end();
  });
}

function apiRequestBinary(method, urlPath) {
  return new Promise((resolve, reject) => {
    const token = getToken();
    const options = {
      hostname: ZEITWERK_HOST,
      port: ZEITWERK_PORT,
      path: urlPath,
      method,
      headers: {
        "Authorization": `Bearer ${token}`,
      },
    };

    const req = http.request(options, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, buffer: Buffer.concat(chunks) }));
    });

    req.on("error", (e) => reject(new Error(`Zeitwerk API error: ${e.message}. Is Zeitwerk running?`)));
    req.end();
  });
}

function apiRequestMultipart(urlPath, fields, filePath) {
  return new Promise((resolve, reject) => {
    const token = getToken();
    const boundary = `----ZeitwerkBoundary${Date.now()}`;
    const fileContent = fs.readFileSync(filePath);
    const fileName = path.basename(filePath);

    const parts = [];
    for (const [name, value] of Object.entries(fields)) {
      parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
    }
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${fileName}"\r\nContent-Type: application/octet-stream\r\n\r\n`));
    parts.push(fileContent);
    parts.push(Buffer.from(`\r\n--${boundary}--\r\n`));
    const payload = Buffer.concat(parts);

    const options = {
      hostname: ZEITWERK_HOST,
      port: ZEITWERK_PORT,
      path: urlPath,
      method: "POST",
      headers: {
        "Authorization": `Bearer ${token}`,
        "Content-Type": `multipart/form-data; boundary=${boundary}`,
        "Content-Length": payload.length,
      },
    };

    const req = http.request(options, (res) => {
      let data = "";
      res.on("data", (chunk) => data += chunk);
      res.on("end", () => {
        try {
          resolve({ status: res.statusCode, body: JSON.parse(data) });
        } catch {
          resolve({ status: res.statusCode, body: data });
        }
      });
    });

    req.on("error", (e) => reject(new Error(`Zeitwerk API error: ${e.message}. Is Zeitwerk running?`)));
    req.write(payload);
    req.end();
  });
}

// --- MCP Protocol ---

// Invoice lines, shared by create_invoice and update_invoice.
const LINE_ITEMS_SCHEMA = {
  type: "array",
  items: {
    type: "object",
    properties: {
      project_id:  { type: "string" },
      hours:       { type: "number" },
      rate:        { type: "number" },
      amount:      { type: "number" },
      description: { type: "string", description: "Optional line text printed instead of the project name, e.g. 'Development, March 2026'" },
      vat_rate:    { type: "number", description: "VAT percentage for this line, e.g. 21, 9 or 0 (optional; defaults to the invoice's tax)" },
    },
    required: ["project_id", "hours", "rate"],
  },
};

// The API wants numeric ids; tool arguments carry them as strings.
function withNumericIDs(invoice) {
  const body = { ...invoice };
  if (body.customer_id !== undefined) body.customer_id = parseInt(body.customer_id, 10);
  if (body.line_items) {
    body.line_items = body.line_items.map(item => ({ ...item, project_id: parseInt(item.project_id, 10) }));
  }
  return body;
}

const TOOLS = [
  {
    name: "start_timer",
    description: "Start the in-app timer for a project. Returns 409 if the timer is already running.",
    inputSchema: {
      type: "object",
      properties: {
        project_id:  { type: "string", description: "Project ID to track time against" },
        description: { type: "string", description: "What you're working on (optional)" },
      },
      required: ["project_id"],
    },
    annotations: { title: "Start Timer", destructiveHint: false, openWorldHint: false },
  },
  {
    name: "stop_timer",
    description: "Stop the running timer and save the elapsed time as a time entry. Returns a message if no timer was running.",
    inputSchema: { type: "object", properties: {}, required: [] },
    annotations: { title: "Stop Timer", destructiveHint: false, openWorldHint: false },
  },
  {
    name: "get_status",
    description: "Get a dashboard summary: today's hours, this week's hours, this month's hours and earnings, and outstanding invoice totals.",
    inputSchema: { type: "object", properties: {}, required: [] },
    annotations: { title: "Get Status", readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "get_customers",
    description: "List all active customers.",
    inputSchema: { type: "object", properties: {}, required: [] },
    annotations: { title: "Get Customers", readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "create_customer",
    description: "Create a new customer.",
    inputSchema: {
      type: "object",
      properties: {
        name:    { type: "string", description: "Customer name" },
        contact: { type: "string", description: "Contact email or name (optional)" },
        address: { type: "string", description: "Billing address (optional)" },
        tax_id:  { type: "string", description: "VAT / tax ID (optional)" },
      },
      required: ["name"],
    },
    annotations: { title: "Create Customer", destructiveHint: false, openWorldHint: false },
  },
  {
    name: "update_customer",
    description: "Update an existing customer. Only supply the fields you want to change.",
    inputSchema: {
      type: "object",
      properties: {
        id:      { type: "string", description: "Customer ID" },
        name:    { type: "string", description: "Customer name" },
        contact: { type: "string", description: "Contact email or name" },
        address: { type: "string", description: "Billing address" },
        tax_id:  { type: "string", description: "VAT / tax ID" },
      },
      required: ["id"],
    },
    annotations: { title: "Update Customer", destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "get_projects",
    description: "List all active projects. Optionally filter by customer_id.",
    inputSchema: {
      type: "object",
      properties: {
        customer_id: { type: "string", description: "Filter by customer ID (optional)" },
      },
    },
    annotations: { title: "Get Projects", readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "create_project",
    description: "Create a new project for a customer.",
    inputSchema: {
      type: "object",
      properties: {
        name:        { type: "string", description: "Project name" },
        customer_id: { type: "string", description: "Customer ID" },
        rate:        { type: "string", description: "Hourly rate" },
      },
      required: ["name", "customer_id", "rate"],
    },
    annotations: { title: "Create Project", destructiveHint: false, openWorldHint: false },
  },
  {
    name: "update_project",
    description: "Update an existing project. Only supply the fields you want to change.",
    inputSchema: {
      type: "object",
      properties: {
        id:          { type: "string", description: "Project ID" },
        name:        { type: "string", description: "Project name" },
        customer_id: { type: "string", description: "Customer ID" },
        rate:        { type: "string", description: "Hourly rate" },
      },
      required: ["id"],
    },
    annotations: { title: "Update Project", destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "get_time_entries",
    description: "Get time entries for a date range. Returns hours, description, project, customer, and amount per entry.",
    inputSchema: {
      type: "object",
      properties: {
        from: { type: "string", description: "Start date YYYY-MM-DD" },
        to:   { type: "string", description: "End date YYYY-MM-DD" },
        project_id: { type: "string", description: "Filter by project ID (optional)" },
      },
      required: ["from", "to"],
    },
    annotations: { title: "Get Time Entries", readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "create_time_entry",
    description: "Log a new time entry.",
    inputSchema: {
      type: "object",
      properties: {
        project_id:  { type: "string", description: "Project ID" },
        hours:       { type: "number", description: "Hours worked (decimal, e.g. 2.5)" },
        date:        { type: "string", description: "Date YYYY-MM-DD" },
        description: { type: "string", description: "Description of work done" },
      },
      required: ["project_id", "hours", "date"],
    },
    annotations: { title: "Create Time Entry", destructiveHint: false, openWorldHint: false },
  },
  {
    name: "update_time_entry",
    description: "Update an existing time entry's hours or description.",
    inputSchema: {
      type: "object",
      properties: {
        id:          { type: "string", description: "Time entry ID" },
        hours:       { type: "number", description: "Updated hours" },
        description: { type: "string", description: "Updated description" },
      },
      required: ["id"],
    },
    annotations: { title: "Update Time Entry", destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "delete_time_entry",
    description: "Soft-delete a time entry.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Time entry ID to delete" },
      },
      required: ["id"],
    },
    annotations: { title: "Delete Time Entry", destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "get_invoices",
    description: "List invoices without their line items. Each has status ('draft', 'unpaid' or 'paid'), subject, paid_date (when paid), reverse_charge and an overdue flag. Optionally filter by status ('draft', 'unpaid', 'paid', or 'overdue' = unpaid and past the due date; drafts are never unpaid or overdue), customer, and invoice-date range.",
    inputSchema: {
      type: "object",
      properties: {
        status:      { type: "string", enum: ["draft", "unpaid", "paid", "overdue"], description: "Filter by status (optional)" },
        customer_id: { type: "string", description: "Only invoices for this customer (optional)" },
        from:        { type: "string", description: "Invoice date on or after, YYYY-MM-DD (optional)" },
        to:          { type: "string", description: "Invoice date on or before, YYYY-MM-DD (optional)" },
      },
    },
    annotations: { title: "Get Invoices", readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "get_invoice",
    description: "Get one invoice including its line items (project name, hours, rate, amount, description, vat_rate) and vat_breakdown: the base and VAT per rate, e.g. [{rate: 21, base: 1000, vat: 210}]. Under reverse_charge the VAT is 0.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Invoice ID" },
      },
      required: ["id"],
    },
    annotations: { title: "Get Invoice", readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "create_invoice",
    description: "Create a new invoice with line items. By default it is final (status 'unpaid'). Use status 'draft' for an invoice that can still be edited with update_invoice and is finalized later; a draft's PDF is marked as a draft. VAT is per line: each line's vat_rate, else the invoice's tax.",
    inputSchema: {
      type: "object",
      properties: {
        customer_id:          { type: "string" },
        status:               { type: "string", enum: ["unpaid", "draft"], description: "'unpaid' (default) creates a final invoice; 'draft' an editable draft" },
        reverse_charge:       { type: "boolean", description: "VAT reverse charged (BTW verlegd): no VAT is charged and the PDF says so. Optional; defaults to the customer's setting" },
        invoice_number:       { type: "string", description: "e.g. 2026-042" },
        invoice_identifier:   { type: "string", description: "e.g. 2026-042" },
        invoice_date:         { type: "string", description: "YYYY-MM-DD" },
        due_date:             { type: "string", description: "YYYY-MM-DD" },
        tax:                  { type: "number", description: "Default VAT percentage for lines without their own vat_rate (e.g. 21.0)" },
        subject:              { type: "string", description: "Optional line printed under the customer's address, e.g. a PO number or project reference" },
        line_items:           LINE_ITEMS_SCHEMA,
      },
      required: ["customer_id", "invoice_date"],
    },
    annotations: { title: "Create Invoice", destructiveHint: false, openWorldHint: false },
  },
  {
    name: "update_invoice",
    description: "Change an invoice. A final invoice can only move between 'unpaid' and 'paid' (optionally with the payment date). A draft can be edited (customer, number, dates, subject, tax, reverse charge, line items) and finalized by setting status 'unpaid'; after that it is locked. A draft can't be marked paid before it is finalized, and a final invoice can't go back to draft.",
    inputSchema: {
      type: "object",
      properties: {
        id:                 { type: "string", description: "Invoice ID" },
        status:             { type: "string", enum: ["unpaid", "paid"], description: "'unpaid' finalizes a draft, or marks a paid invoice unpaid again; 'paid' marks a final invoice paid" },
        paid_date:          { type: "string", description: "Day the payment was received, YYYY-MM-DD (optional, default today; only with status 'paid')" },
        customer_id:        { type: "string", description: "Draft only" },
        invoice_identifier: { type: "string", description: "Draft only: the invoice number, e.g. 2026-042" },
        invoice_date:       { type: "string", description: "Draft only: YYYY-MM-DD" },
        due_date:           { type: "string", description: "Draft only: YYYY-MM-DD" },
        subject:            { type: "string", description: "Draft only; an empty string removes it" },
        tax:                { type: "number", description: "Draft only: default VAT percentage for lines without their own vat_rate" },
        reverse_charge:     { type: "boolean", description: "Draft only: VAT reverse charged (BTW verlegd)" },
        line_items:         { ...LINE_ITEMS_SCHEMA, description: "Draft only: replaces all lines" },
      },
      required: ["id"],
    },
    annotations: { title: "Update Invoice", destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "delete_invoice",
    description: "Delete an invoice and its line items. Confirm with the user first.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Invoice ID" },
      },
      required: ["id"],
    },
    annotations: { title: "Delete Invoice", destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "get_invoice_pdf",
    description: "Download an invoice as a PDF. Returns the local file path where the PDF was saved.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Invoice ID" },
      },
      required: ["id"],
    },
    annotations: { title: "Get Invoice PDF", destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "import_time_entries",
    description: "Import time entries from an Excel (.xlsx, .xls) or CSV (.csv) file. All entries are assigned to the specified project. Returns the number of imported entries plus any warnings or errors.",
    inputSchema: {
      type: "object",
      properties: {
        file_path: { type: "string", description: "Absolute path to the .xlsx, .xls, or .csv file to import" },
        project_id: { type: "string", description: "Project ID to assign all imported entries to" },
      },
      required: ["file_path", "project_id"],
    },
    annotations: { title: "Import Time Entries", destructiveHint: false, openWorldHint: false },
  },
];

async function callTool(name, args) {
  let result;

  switch (name) {
    case "start_timer":
      result = await apiRequest("POST", "/timer/start", { ...args, project_id: parseInt(args.project_id, 10) });
      break;
    case "stop_timer":
      result = await apiRequest("POST", "/timer/stop");
      break;
    case "get_status":
      result = await apiRequest("GET", "/status");
      break;
    case "get_customers":
      result = await apiRequest("GET", "/customers");
      break;
    case "get_projects": {
      const qs = args.customer_id ? `?customer_id=${args.customer_id}` : "";
      result = await apiRequest("GET", `/projects${qs}`);
      break;
    }
    case "create_customer":
      result = await apiRequest("POST", "/customers", args);
      break;
    case "update_customer": {
      const { id, ...body } = args;
      result = await apiRequest("PATCH", `/customers/${id}`, body);
      break;
    }
    case "create_project":
      result = await apiRequest("POST", "/projects", { ...args, customer_id: parseInt(args.customer_id, 10), rate: parseFloat(args.rate) });
      break;
    case "update_project": {
      const { id, ...body } = args;
      if (body.customer_id) body.customer_id = parseInt(body.customer_id, 10);
      if (body.rate !== undefined) body.rate = parseFloat(body.rate);
      result = await apiRequest("PATCH", `/projects/${id}`, body);
      break;
    }
    case "get_time_entries": {
      let qs = `?from=${args.from}&to=${args.to}`;
      if (args.project_id) qs += `&project_id=${args.project_id}`;
      result = await apiRequest("GET", `/time-entries${qs}`);
      break;
    }
    case "create_time_entry":
      result = await apiRequest("POST", "/time-entries", { ...args, project_id: parseInt(args.project_id, 10) });
      break;
    case "update_time_entry": {
      const { id, ...body } = args;
      result = await apiRequest("PATCH", `/time-entries/${id}`, body);
      break;
    }
    case "delete_time_entry":
      result = await apiRequest("DELETE", `/time-entries/${args.id}`);
      break;
    case "get_invoices": {
      const params = new URLSearchParams();
      for (const key of ["status", "customer_id", "from", "to"]) {
        if (args[key]) params.set(key, args[key]);
      }
      const qs = params.toString();
      result = await apiRequest("GET", `/invoices${qs ? `?${qs}` : ""}`);
      break;
    }
    case "get_invoice":
      result = await apiRequest("GET", `/invoices/${encodeURIComponent(args.id)}`);
      break;
    case "delete_invoice":
      result = await apiRequest("DELETE", `/invoices/${encodeURIComponent(args.id)}`);
      break;
    case "create_invoice":
      result = await apiRequest("POST", "/invoices", withNumericIDs(args));
      break;
    case "update_invoice": {
      const { id, ...body } = args;
      result = await apiRequest("PATCH", `/invoices/${encodeURIComponent(id)}`, withNumericIDs(body));
      break;
    }
    case "get_invoice_pdf": {
      const pdfResult = await apiRequestBinary("GET", `/invoices/${args.id}/pdf`);
      if (pdfResult.status >= 400) {
        throw new Error(`Zeitwerk API returned ${pdfResult.status}`);
      }
      const outPath = path.join(os.homedir(), "Downloads", `zeitwerk-invoice-${args.id}.pdf`);
      fs.writeFileSync(outPath, pdfResult.buffer);
      return JSON.stringify({ saved_to: outPath });
    }
    case "import_time_entries": {
      result = await apiRequestMultipart("/time-entries/import", { project_id: parseInt(args.project_id, 10) }, args.file_path);
      break;
    }
    default:
      throw new Error(`Unknown tool: ${name}`);
  }

  if (result.status >= 400) {
    throw new Error(`Zeitwerk API returned ${result.status}: ${JSON.stringify(result.body)}`);
  }

  return JSON.stringify(result.body, null, 2);
}

// --- Stdio MCP loop ---

const rl = readline.createInterface({ input: process.stdin });
const pending = new Map();

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

rl.on("line", async (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }

  const { id, method, params } = msg;

  try {
    if (method === "initialize") {
      send({ jsonrpc: "2.0", id, result: {
        protocolVersion: "2025-11-25",
        capabilities: { tools: {} },
        serverInfo: { name: "zeitwerk", version: "1.1.0" },
      }});
    } else if (method === "tools/list") {
      send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
    } else if (method === "tools/call") {
      try {
        const text = await callTool(params.name, params.arguments || {});
        send({ jsonrpc: "2.0", id, result: {
          content: [{ type: "text", text }],
          isError: false,
        }});
      } catch (toolErr) {
        // Unknown tool → protocol error; all other failures → tool execution error
        if (toolErr.message.startsWith("Unknown tool:")) {
          send({ jsonrpc: "2.0", id, error: { code: -32602, message: toolErr.message } });
        } else {
          send({ jsonrpc: "2.0", id, result: {
            content: [{ type: "text", text: toolErr.message }],
            isError: true,
          }});
        }
      }
    } else if (method === "notifications/initialized") {
      // no response needed
    } else {
      send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
    }
  } catch (err) {
    send({ jsonrpc: "2.0", id, error: { code: -32000, message: err.message } });
  }
});
