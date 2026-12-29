import { section } from "@earendil-works/pi-durable";
import type { Feature } from "./features.js";
import {
  instructionPrompt,
  instructionSectionKeys,
  skillsPrompt,
  type Resources,
} from "./resources.js";

function instructionSections(resources: Resources) {
  const loaded = resources.instructions.files.filter((file) => file.status === "loaded");
  const keys = instructionSectionKeys(resources.instructions.files);
  return loaded.map((file, index) =>
    section(keys[index] ?? file.path, () => instructionPrompt(file), { tag: false }),
  );
}

export function promptFeature(
  cwd: string,
  readOnly: boolean,
  resources: Resources | undefined,
  read: boolean,
): Feature {
  return {
    name: "prompt",
    build: () => ({
      order: 0,
      tools: [],
      sections: [
        section(
          "preamble",
          () =>
            readOnly
              ? "You are Wu, a concise coding agent in read-only mode. Find files by name, search text and read project-relative text files. You cannot edit files or run commands."
              : "You are Wu, a concise coding agent. Inspect before editing. Verify your work. Ask before destructive actions.",
          { tag: false },
        ),
        section("cwd", () => cwd),
        // One untagged section per loaded instruction file, keyed by a digest of the
        // ordered path set plus its position: a content edit patches one section and a
        // membership or candidate change restates the whole set in root-to-launch order.
        ...(resources ? instructionSections(resources) : []),
        // The section tells the model to load skills with `read`; without that
        // tool the workflow cannot run. `/skill:name` still works from the
        // snapshotted bodies.
        ...(resources && read && skillsPrompt(resources.skills)
          ? [section("skills", () => skillsPrompt(resources.skills))]
          : []),
      ],
    }),
  };
}
