# Credits

## Built on

Wu builds on [Pi](https://github.com/earendil-works/pi) from Mario Zechner, Earendil Works and contributors. These Pi packages are MIT-licensed; see the [pinned versions](package.json).

- [Pi Durable](https://github.com/earendil-works/pi/tree/main/packages/durable) runs the agent loop and tasks, executes tools, and supplies session persistence and recovery.
- [Chord](https://github.com/earendil-works/pi/tree/main/packages/chord) composes trusted features and owns the lifetimes of session services.
- `pi-ai`, `pi-tui`, `pi-codemode`, `pi-mcp` and `pi-schema` supply model APIs, terminal components, the JavaScript sandbox, MCP and schema validation.

## Other projects and inspiration

- [Code Mode](https://blog.cloudflare.com/code-mode) it helped me to understand what tool for when and where.
- [Hugging Face’s Tau](https://github.com/huggingface/tau) inspired the idea of a coding agent small enough to read and learn from.
- Fragmented’s [Understanding Pi Durable with Mario & Armin of Earendil](https://www.youtube.com/watch?v=7mBQknCnovM) was an inspiring conversation about explicit tasks, recovery and the primitives behind durable agents. It took me three watches to understand it.
- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) by DeepSeek AI inspired our thinking on composable features. Its Cordis-based architecture makes the agent loop, tools and system prompt plugins. It is an inspiration, not a dependency. Hugging Face’s [DSH explainer](https://www.youtube.com/watch?v=9F9x3MufdMQ) is a helpful walkthrough.
- Mario Zechner’s [Pi Durable talk at Vienna AI Engineering](https://www.youtube.com/watch?v=EreOxs9Vvrg) as and a deep dive into durable execution, recovery and scheduling. Feels like bootleg mixtape. My head still hurts. In a good way.
- [The Harness Playbook](https://stencil.so/blog/harness-playbook) is a valuable reference for agent harness design, especially durable session state, bounded tool execution and treating interfaces as views of a shared session.
- [Pi Roam](https://www.npmjs.com/package/@earendil-works/pi-roam) shows how a full application can compose features with Chord and run sessions with Durable. Wu borrows ideas from Roam, not its server or worker processes.
