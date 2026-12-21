import { readFile, writeFile } from "node:fs/promises";
import { once } from "node:events";
import lockfile from "proper-lockfile";
import { createModels } from "@earendil-works/pi-ai/models";
import { piLogin } from "../dist/pi-auth.js";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";

const [file, action] = process.argv.slice(2);
const gate = () => once(process, "message");
if (action === "renew") {
  const store = piLogin(file);
  const models = createModels({ credentials: store });
  const provider = builtinProviders().find((item) => item.id === "openai");
  models.setProvider({
    ...provider,
    auth: {
      oauth: {
        ...provider.auth.oauth,
        async refresh(current) {
          const wait = gate();
          process.send("refresh");
          await wait;
          return { ...current, access: "new-access-sentinel", expires: Date.now() + 3_600_000 };
        },
      },
    },
  });
  process.send("checking");
  const result = await models.getAuth("openai");
  await store.settleCredentialWrites();
  process.send(result?.auth.apiKey === "new-access-sentinel" ? "rotated" : "absent");
} else if (action === "pi-sync-check") {
  try {
    const release = lockfile.lockSync(file);
    release();
    process.send("taken");
  } catch (error) {
    if (error?.code !== "ELOCKED") throw error;
    process.send("busy");
  }
} else {
  const release = await lockfile.lock(file, {
    stale: 30_000,
    retries: { retries: 40, minTimeout: 10, maxTimeout: 50 },
  });
  try {
    const wait = gate();
    process.send("locked");
    await wait;
    if (action !== "hold") {
      const data = JSON.parse(await readFile(file, "utf8"));
      if (action === "logout") delete data.openai;
      else if (action === "malformed") {
        await writeFile(file, "{sentinel-partial");
        process.send("changed");
      } else data.other = { peer: true };
      if (action !== "malformed") await writeFile(file, JSON.stringify(data, null, 2));
    }
  } finally {
    await release();
  }
  process.send("released");
}
process.disconnect();
