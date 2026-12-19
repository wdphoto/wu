# Credits

- [Pi](https://github.com/earendil-works/pi) provides Wu’s runtime through five MIT-licensed packages: `@earendil-works/pi-durable`, `@earendil-works/chord`, `@earendil-works/pi-ai`, `@earendil-works/pi-tui` and `@earendil-works/pi-codemode`.
- [Hugging Face’s Tau](https://github.com/huggingface/tau) inspired the idea of a coding agent small enough to read and learn from.
- [The Harness Playbook](https://stencil.so/blog/harness-playbook) is a valuable reference for agent harness design, especially durable session state, bounded tool execution and treating interfaces as views of a shared session.
- Fragmented’s [Understanding Pi Durable with Mario & Armin of Earendil](https://www.youtube.com/watch?v=7mBQknCnovM) was an inspiring conversation about explicit tasks, recovery and the primitives behind durable agents. It took me three watches to understand it.
- Hugging Face’s [DeepSeek Harness (DSH) explained](https://www.youtube.com/watch?v=9F9x3MufdMQ) explores an intriguing architecture: everything is a plugin, including the agent loop, tools and system prompt. Its use of Cordis to manage plugin lifecycles and dependencies makes the harness itself extensible.
- Mario Zechner’s [Pi Durable talk at Vienna AI Engineering](https://www.youtube.com/watch?v=EreOxs9Vvrg) was a major inspiration and a deep dive into durable execution, recovery and scheduling. It has the energy of a bootleg live album passed to you in a back alley: a little rough around the edges, full of ideas, and somehow better for it. My head still hurts.
