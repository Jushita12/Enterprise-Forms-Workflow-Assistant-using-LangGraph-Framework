import { env } from "../config/env.js";
import { initDatabase } from "../db/database.js";

initDatabase(env.databasePath, { reset: true });
console.log(`Database reset and demo data loaded: ${env.databasePath}`);
