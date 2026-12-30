import { runVideoQACommand } from "../../../scripts/video-qa-runner.mts";
export { runQA } from "../../../scripts/video-qa-runner.mts";

if (import.meta.main) await runVideoQACommand();
