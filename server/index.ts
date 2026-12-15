import { env } from "./config/env.js";
import { initDatabase } from "./db/database.js";
import { buildApp } from "./api/app.js";
import { agentRuntime } from "./agent/runtime.js";

async function main() {
  initDatabase(env.databasePath);
  const app = await buildApp({ logger: false });
  await app.listen({ port: env.port, host: "0.0.0.0" });
  const url = `http://localhost:${env.port}`;
  const model = agentRuntime.modelInfo();
  console.log(`\n  Enterprise Forms & Workflow Assistant`);
  console.log(`  API + web UI:  ${url}`);
  console.log(`  Database:      ${env.databasePath}`);
  console.log(`  Agent model:   ${model.label}${model.reason ? ` (${model.reason})` : ""}\n`);
  if (process.argv.includes("--open")) {
    try {
      const { default: open } = await import("open");
      await open(url);
    } catch {
      console.log(`  Open ${url} in your browser.`);
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
