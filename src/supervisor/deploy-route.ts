import type { Rule } from "../orchestrator/pipeline.ts";
import { WEB_CHAT } from "../interfaces/web-chat.ts";

/** Source of the deploy.* events the running rhobot makes from the supervisor's outbox. */
export const SUPERVISOR_SOURCE = "Supervisor";

/**
 * A deploy result with no open thread to tell (a direct deploy, a closed requester, a rollback) skips the router. Success is
 * dropped: the user approved it and the deploy history keeps it, and a "배포 완료" notice in a new web chat thread per deploy
 * only cluttered the chat list. Failure opens a new web chat thread whose agent explains it. With a threadId it passes.
 */
export function deployRoute(): Rule {
  return {
    name: "deploy-route",
    evaluate(event) {
      if (event.source !== SUPERVISOR_SOURCE || event.threadId !== undefined) return "pass";
      const origin = { interface: WEB_CHAT, address: event.id.slice(0, 8) };
      if (event.type === "deploy.succeeded") return "drop";
      if (event.type === "deploy.failed") return { route: { newThread: origin } };
      return "pass";
    },
  };
}
