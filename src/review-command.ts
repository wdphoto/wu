// Also needed before a session exists (resource reservations and help).
export const reviewCommand = Object.freeze({
  name: "/review",
  description: "Ask a fresh read-only reviewer",
  usage: "/review SCOPE",
  run(session: { review(scope: string): Promise<string | undefined> }, scope: string) {
    return session.review(scope);
  },
});
