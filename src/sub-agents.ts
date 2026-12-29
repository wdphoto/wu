import type { Context } from "@earendil-works/chord/context";
import {
  AgentDoc,
  configure,
  type RegistrySnapshot,
  type ConversationId,
  type Extension,
  type TaskId,
  type Tx,
} from "@earendil-works/pi-durable";

// A declaration selects from an existing private profile. It neither installs
// that profile nor gives a caller permission to create the owning task.
export function subAgent(
  profile: Extension,
  {
    id,
    task,
    instructions,
    tools,
  }: {
    id: string;
    task: string;
    instructions: string;
    tools: readonly string[];
  },
) {
  const requested = new Set(tools);
  if (!id.trim() || !task.trim() || !instructions.trim() || requested.size !== tools.length)
    throw Error(`Invalid sub-agent declaration: ${id}`);
  const selected = (profile.tools ?? []).filter((tool) => requested.has(tool.name));
  for (const tool of selected) {
    if (!requested.delete(tool.name)) throw Error(`Duplicate private tool: ${tool.name}`);
  }
  if (requested.size) throw Error(`Missing private tools for ${id}: ${[...requested].join(", ")}`);
  const name = profile.name;
  const permitted = Object.freeze(selected.map((tool) => tool.name));
  return Object.freeze({
    id,
    task,
    profile: name,
    tools: permitted,
    async open(
      runtime: {
        taskId: TaskId;
        registry: RegistrySnapshot;
        commit(change: (tx: Tx) => Promise<undefined>, context: Context): Promise<void>;
      },
      context: Context,
      assignment: readonly string[],
    ) {
      const active = runtime.registry.extension(name);
      if (!active || selected.some((tool) => !active.tools?.includes(tool)))
        throw Error(`Private profile changed for ${id}`);
      if (assignment.some((tool) => !permitted.includes(tool)))
        throw Error(`Invalid assignment for ${id}`);
      const tools = selected.filter((tool) => assignment.includes(tool.name));
      let child: ConversationId | undefined;
      await runtime.commit(async (tx) => {
        const owner = runtime.taskId;
        const record = await tx.task(owner);
        const parent = record && (await tx.conversation(record.conversationId));
        if (!parent || parent.owner || record?.kind !== task) throw Error(`Wrong task for ${id}`);
        // A retry joins the original child without applying a newer role to it.
        const existing = (await tx.scanConversations({ ownerTaskId: owner }, 1)).items[0];
        if (existing) {
          const previous = await tx.doc(AgentDoc, existing.id);
          if (
            !Array.isArray(previous.extensions) ||
            previous.extensions.length !== 1 ||
            previous.extensions[0] !== name ||
            !Array.isArray(previous.tools) ||
            previous.tools.some((tool) => !assignment.includes(tool))
          )
            throw Error(`Private grant changed for ${id}`);
          child = existing.id;
          return;
        }
        const created = await tx.createConversation({ ownership: { kind: "task", taskId: owner } });
        // Override inherited settings in the creation transaction. An empty
        // selection means no executable tools, never the root's defaults.
        await configure(tx, created.id, {
          extensions: [active],
          tools,
          modelTools: null,
          instructions,
          maxTurns: 50,
          compaction: { enabled: false },
        });
        child = created.id;
      }, context);
      if (child === undefined) throw Error(`Missing child for ${id}`);
      return child;
    },
  });
}

export type SubAgent = ReturnType<typeof subAgent>;

export function privateProfiles(
  rows: readonly { plugin: string; value: { agents?: readonly SubAgent[] } }[],
  grants: readonly { plugin: string; task: string; extension: Extension }[],
) {
  const profiles = new Map<string, Extension>();
  const ids = new Set<string>();
  for (const { plugin, value } of rows) {
    for (const agent of value.agents ?? []) {
      if (ids.has(agent.id)) throw Error(`Duplicate sub-agent: ${agent.id}`);
      ids.add(agent.id);
      const grant = grants.find(
        (g) => g.plugin === plugin && g.task === agent.task && g.extension.name === agent.profile,
      );
      if (
        !grant ||
        agent.tools.some((name) => !grant.extension.tools?.some((tool) => tool.name === name))
      )
        throw Error(`No private grant for ${plugin} sub-agent ${agent.id}`);
      const prior = profiles.get(agent.profile);
      if (prior && prior !== grant.extension)
        throw Error(`Conflicting private profile: ${agent.profile}`);
      profiles.set(agent.profile, grant.extension);
    }
  }
  return profiles;
}
