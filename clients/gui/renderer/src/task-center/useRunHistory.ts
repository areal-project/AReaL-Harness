import type { Data } from "../services.js";
export const mergeRuns = (previous: Data[], next: Data[]) => [
  ...new Map([...previous, ...next].map((run) => [run.id, run])).values(),
];
