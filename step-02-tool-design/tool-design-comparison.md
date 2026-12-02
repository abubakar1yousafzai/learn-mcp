# Bad tool vs good tool: `save` vs `create_note`

Both tools save a sales note to the same Workers KV store. Only the design differs:

- Bad: [`src/tools/bad-create-note.ts`](src/tools/bad-create-note.ts). It is not registered, so clients never see it.
- Good: [`src/tools/create-note.ts`](src/tools/create-note.ts).

The model never reads the code. It only sees the name, title, description, input schema and annotations that `tools/list` sends, and it decides from those alone. So the design is the whole message.

## What the model sees

**Bad**

```json
{
  "name": "save",
  "inputSchema": {
    "type": "object",
    "properties": { "data": { "type": "string" }, "type": { "type": "string" } }
  }
}
```

**Good** (shortened)

```json
{
  "name": "create_note",
  "title": "Create a note",
  "description": "Save a new sales note and return it with its new ID. Use this only when the user asks to write down, save or remember something as a note. Each call adds another note, so do not call it again to retry or to change a note that already exists.",
  "inputSchema": {
    "type": "object",
    "required": ["title", "body"],
    "properties": {
      "title": { "type": "string", "minLength": 1, "maxLength": 100, "description": "A short headline, for example \"Call with Ali at Karachi Foods\"." },
      "body": { "type": "string", "minLength": 1, "maxLength": 2000, "description": "The note itself, in the user's words..." },
      "category": { "enum": ["call", "meeting", "follow_up", "order", "general"], "default": "general", "description": "What kind of note this is..." }
    }
  },
  "outputSchema": { "...": "the saved note, with its id" },
  "annotations": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": false, "openWorldHint": false }
}
```

## Side by side

| | Bad: `save` | Good: `create_note` | Why the good one gets called correctly |
|---|---|---|---|
| Name | `save` | `create_note` | A verb plus a noun says what it does and to what. `save` could mean a file, a setting or a draft, so the model may call it for the wrong job, or skip it when the user says "note this down". |
| Description | none | What it does, when to use it, what not to do | The model picks tools by matching the user's words to descriptions. With no description it can only guess from the name. |
| Required fields | none | `title`, `body` | The model knows what it must supply. With everything optional it may send `{}`. |
| Field meaning | `data`, `type` | `title`, `body`, `category`, each with `.describe()` and an example | The model knows what goes where. With `data` it might pass JSON, a title or the whole chat. |
| Allowed values | `type` is any string | `category` is an enum of 5 values | The model can only pick a value the server understands. With free text it sends `"phone call"` or `"Call"`, and the note is quietly filed as `general`. |
| Limits | none | 1 to 100 and 1 to 2,000 characters | A bad length is caught before any work is done, with a message saying the limit. |
| Annotations | none | write, not destructive, not idempotent | Hosts assume the worst when hints are missing, so `save` gets extra prompts (and fails the directory review). `idempotentHint: false` warns that a retry saves twice. |
| Errors | throws `"bad input"` | `isError` with the field and the fix, from the schema or `errors.ts` | The model can correct the call itself. `"bad input"` gives it nothing to fix, so it gives up or retries the same call. |
| Result | `"ok"` | Note with its new `id`, as text and `structuredContent` | The model can confirm to the user and pass the ID to `get_note` or `delete_note`. After `"ok"` it cannot refer to what it made. |

## Example: "Note that Ali at Karachi Foods wants a price list by Friday"

| | Bad `save` | Good `create_note` |
|---|---|---|
| Is the tool picked? | Maybe. Nothing links "note" to `save`. | Yes. The description says "save or remember something as a note". |
| Arguments sent | A guess, such as `{ "data": "Ali price list", "type": "reminder" }` | `{ "title": "Price list for Ali at Karachi Foods", "body": "Ali wants a price list by Friday.", "category": "follow_up" }` |
| What is stored | Title and body are the same short text. `type` is not a known value, so the note becomes `general` | A clear title, the full text, and the right category |
| Can it be found or deleted later? | Only by listing everything, because no ID came back | Yes, by the returned `id` |

## The lesson

Tool names, descriptions and schemas are prompts. Every rule that lives in the schema (required fields, enums, limits) is a mistake the model cannot make. Every hint in a description or an error message is a wrong call it does not have to guess its way out of. The good version is longer, but every extra line removes a guess, and fewer guesses mean more correct calls.
