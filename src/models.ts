/** Pi owns logins; Wu uses the shared provider registry. */
export { piLogin } from "./pi-auth.js";
export { openProviders, openProvidersSync } from "./providers.js";
import { openProvidersSync } from "./providers.js";

/** Legacy synchronous entry point for focused OpenAI/model tests. */
export function openAI() {
  return openProvidersSync();
}
