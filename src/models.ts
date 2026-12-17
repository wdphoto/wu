/** Pi owns its login. Wu reads it read-only through the shared provider
 * registry; there is no separate provider registry in this module. */
export { piLogin } from "./pi-auth.js";
export { openProviders, openProvidersSync } from "./providers.js";
import { openProvidersSync } from "./providers.js";

/** Legacy synchronous entry point for focused OpenAI/model tests. */
export function openAI() {
  return openProvidersSync();
}
