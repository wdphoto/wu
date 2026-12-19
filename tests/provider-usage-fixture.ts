function usageToken(payload: Record<string, unknown>) {
  return `fixture.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.fixture`;
}

export const nativeToken = usageToken({
  iss: "https://auth.openai.com",
  aud: "https://api.openai.com/v1",
  scope: "chatgpt.tokens.use.direct",
  client_id: "wu-test-registration",
});
export const codexToken = usageToken({
  "https://api.openai.com/auth": { chatgpt_account_id: "wu-test-account" },
});
