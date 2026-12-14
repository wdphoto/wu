// Loaded before the CLI imports its provider. Even if a command is mistaken
// for a prompt, a test must fail rather than send it with the dummy key.
globalThis.fetch = async () => {
  process.exitCode = 1;
  throw new Error("Unexpected fetch in an offline Wu test");
};
