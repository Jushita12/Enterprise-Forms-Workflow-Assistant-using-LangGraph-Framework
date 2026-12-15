import { env } from "../config/env.js";
import { fromUTC, type ISODate } from "./dates.js";

/** Central clock so tests and demos can pin "today". */
let override: ISODate | undefined = env.demoToday;

export const clock = {
  today(): ISODate {
    if (override) return override;
    const now = new Date();
    // Local calendar date of the server
    return fromUTC(new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())));
  },
  nowIso(): string {
    return new Date().toISOString();
  },
  setToday(d: ISODate | undefined) {
    override = d;
  },
};
