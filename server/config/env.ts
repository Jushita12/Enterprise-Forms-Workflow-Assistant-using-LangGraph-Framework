import "dotenv/config";

export type AgentMode = "auto" | "llm" | "demo";

export const env = {
  port: Number(process.env.PORT ?? 3000),
  databasePath: process.env.DATABASE_PATH ?? "./data/app.db",
  agentMode: (process.env.AGENT_MODE ?? "auto") as AgentMode,
  llmProvider: process.env.LLM_PROVIDER ?? "anthropic",
  llmModel: process.env.LLM_MODEL ?? "claude-sonnet-4-5",
  demoToday: process.env.DEMO_TODAY,
};
