// server.mjs
import {
  McpServer,
  ResourceTemplate,
} from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { promises as fs } from "fs";
import path from "path";
import { fileURLToPath } from "url";

// --- tiny file-backed storage ---
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, "data");
const NOTES_PATH = path.join(DATA_DIR, "notes.json");

async function ensureStorage() {
  await fs.mkdir(DATA_DIR, { recursive: true });
  try {
    await fs.access(NOTES_PATH);
  } catch {
    await fs.writeFile(NOTES_PATH, "[]");
  }
}
async function loadNotes() {
  try {
    return JSON.parse(await fs.readFile(NOTES_PATH, "utf-8"));
  } catch {
    return [];
  }
}
async function saveNotes(notes) {
  await fs.writeFile(NOTES_PATH, JSON.stringify(notes, null, 2));
}
function nowISO() {
  return new Date().toISOString();
}

// --- MCP server setup ---
const server = new McpServer({ name: "notes-mcp", version: "1.0.0" });

// Resources
server.registerResource(
  "notes-index",
  "notes://index",
  {
    title: "All Notes (index)",
    description: "JSON index of all notes (id, title, timestamps)",
    mimeType: "application/json",
  },
  async (uri) => {
    const notes = await loadNotes();
    const index = notes.map(({ id, title, createdAt, updatedAt }) => ({
      id,
      title,
      createdAt,
      updatedAt,
    }));
    return {
      contents: [{ uri: uri.href, text: JSON.stringify(index, null, 2) }],
    };
  }
);

// Dynamic note resource: note://{id}
server.registerResource(
  "note",
  new ResourceTemplate("note://{id}", { list: undefined }),
  {
    title: "Single Note",
    description: "Markdown view of a single note by id",
    mimeType: "text/markdown",
  },
  async (uri, { id }) => {
    const notes = await loadNotes();
    const note = notes.find((n) => n.id === id);
    if (!note) {
      return {
        contents: [
          { uri: uri.href, text: `# Not found\n\nNo note with id ${id}` },
        ],
      };
    }
    const md = `# ${note.title}

${note.body}

---

Created: ${note.createdAt}
Updated: ${note.updatedAt}
(ID: ${note.id})`;
    return { contents: [{ uri: uri.href, text: md }] };
  }
);

// Tools
server.registerTool(
  "add_note",
  {
    title: "Add Note",
    description: "Create a new note",
    inputSchema: {
      title: z.string().min(1, "Title required"),
      body: z.string().min(1, "Body required"),
    },
  },
  async ({ title, body }) => {
    await ensureStorage();
    const notes = await loadNotes();
    const id = Math.random().toString(36).slice(2, 10);
    const ts = nowISO();
    notes.push({ id, title, body, createdAt: ts, updatedAt: ts });
    await saveNotes(notes);
    return {
      content: [
        { type: "text", text: `Created note "${title}" (id: ${id}).` },
        {
          type: "resource_link",
          uri: `note://${id}`,
          name: title,
          mimeType: "text/markdown",
          description: "Open the created note",
        },
      ],
    };
  }
);

server.registerTool(
  "list_notes",
  {
    title: "List Notes",
    description: "List all notes as resource links",
    inputSchema: {},
  },
  async () => {
    const notes = await loadNotes();
    return {
      content: [
        { type: "text", text: `Found ${notes.length} note(s).` },
        ...notes.map((n) => ({
          type: "resource_link",
          uri: `note://${n.id}`,
          name: n.title,
          mimeType: "text/markdown",
          description: `Created ${n.createdAt}`,
        })),
        {
          type: "resource_link",
          uri: "notes://index",
          name: "notes-index.json",
          mimeType: "application/json",
          description: "Full index",
        },
      ],
    };
  }
);
server.registerTool(
  "search_notes",
  {
    title: "Search Notes",
    description: "Full-text search over id/title/body",
    inputSchema: { query: z.string().min(1) },
  },
  async ({ query }) => {
    const notes = await loadNotes();
    const q = query.trim().toLowerCase();

    const matches = notes.filter(
      (n) =>
        n.id.toLowerCase().includes(q) ||
        n.title.toLowerCase().includes(q) ||
        n.body.toLowerCase().includes(q)
    );

    return {
      content: [
        { type: "text", text: `Matches: ${matches.length}` },
        ...matches.map((n) => ({
          type: "resource_link",
          uri: `note://${n.id}`,
          name: `${n.title} (id: ${n.id})`,
          mimeType: "text/markdown",
          description: `Updated ${n.updatedAt}`,
        })),
      ],
    };
  }
);

server.registerTool(
  "delete_note",
  {
    title: "Delete Note",
    description: "Delete a note by id",
    inputSchema: { id: z.string().min(1) },
  },
  async ({ id }) => {
    const notes = await loadNotes();
    const before = notes.length;
    const remaining = notes.filter((n) => n.id !== id);
    await saveNotes(remaining);
    const removed = before - remaining.length;
    return {
      content: [
        {
          type: "text",
          text: removed ? `Deleted id ${id}.` : `No note with id ${id}.`,
        },
      ],
    };
  }
);

// Prompt (re-usable interaction)
server.registerPrompt(
  "summarize-notes",
  {
    title: "Summarize Notes",
    description: "Ask the model to summarize a set of notes by id",
    argsSchema: {
      // Accept array OR string; normalize to array
      ids: z.preprocess((val) => {
        if (Array.isArray(val)) return val;
        if (typeof val === "string") {
          // Try JSON first: '["a","b"]'
          try {
            const parsed = JSON.parse(val);
            if (Array.isArray(parsed)) return parsed;
          } catch {}
          // Fallback: split on commas/whitespace: 'a,b' or 'a b'
          return val
            .split(/[,\s]+/)
            .map((s) => s.trim().replace(/^["'\[]|["'\]]$/g, ""))
            .filter(Boolean);
        }
        return val;
      }, z.array(z.string()).min(1)),
    },
  },
  ({ ids }) => ({
    messages: [
      {
        role: "user",
        content: {
          type: "text",
          text: `You are given note URIs. Read each note and provide a concise summary with bullet points and key themes.

Notes:
${ids.map((id) => `- note://${id}`).join("\n")}`,
        },
      },
    ],
  })
);

// Start stdio transport (no stdout logging!)
const transport = new StdioServerTransport();
await server.connect(transport);
