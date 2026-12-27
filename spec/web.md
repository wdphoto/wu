# Web search and fetch

[Contract index](../SPEC.md) · [Architecture](README.md)

`web_search` and `web_fetch` require a coding session, permission through
`defaultTools` and a stored Pi `ollama-cloud` API key at open. Reload after
adding it. No Ollama chat model or extension is required. Direct and nested
calls check the checkout and are unsafe to replay.

- Read the stored key at request time. Never export it, fall back to another
  credential or follow API redirects. Send it only to `https://ollama.com`.
  Discovery doesn’t establish access or authorize spending.
- Wu instructs the model to avoid sensitive queries and URLs. It doesn’t
  scan for secrets. Queries and page URLs, including query parameters, go to
  Ollama when the tool runs. Search returns up to ten results (default three).
  Snippets are leads, not evidence.
- Fetch accepts HTTP(S) URLs. Reject IP literals, embedded login credentials,
  nondefault ports and recognizable local names. Ollama retrieves pages.
  Wu doesn’t resolve or contact the page host.
- Bound time, response bytes and output. Require HTTP 200 without
  `Content-Range` and validate the JSON body regardless of media type.
  Mark remote text untrusted. Report safe errors without retry or fallback.
  Keep results in session history, not a separate cache.

## Example: a private URL

A recognizable local hostname is blocked. A public URL containing a private
query string can still be sent. Remove tokens and private details before
asking for a lookup, or [disable both web tools](../docs/quickstart.md#set-your-defaults).

---

**Source:** [ollama-web](../src/ollama-web.ts) · [session](../src/session.ts)

**Tests:** [ollama-web](../tests/ollama-web.test.ts) · [project-identity](../tests/project-identity.test.ts)
