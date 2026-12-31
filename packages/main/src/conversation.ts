/**
 * What one step tells the native session. The engine keeps its own
 * conversation, so a step sends only what that conversation lacks: the user
 * messages it was not sent yet, everything so far when it is new, and the
 * instructions again when they changed (both engines keep the ones a
 * conversation began with, also over a resume).
 */
import { createHash } from "node:crypto";
import type { GenerateOptions } from "@deepseek-ai/dsh-llm";

type Messages = GenerateOptions["messages"];

/** What a native session was told: how many user messages, which ones, and which instructions. */
export interface Known {
  users: number;
  digest: string;
  instructions: string;
}

const digestOf = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 32);

/** The text of a message; images arrive as text, since the routes declare text input only. */
export function textOf(content: unknown): string {
  if (!Array.isArray(content)) return typeof content === "string" ? content : "";
  return content
    .map((block: { type?: string; text?: string }) => (block.type === "text" && typeof block.text === "string" ? block.text : ""))
    .filter((text) => text !== "")
    .join("\n");
}

const userTexts = (messages: Messages): string[] =>
  messages.filter((message) => message.role === "user").map((message) => textOf(message.content)).filter((text) => text !== "");

/** Where the messages after the agent's last answer begin. */
function afterLastAnswer(messages: Messages): number {
  return messages.findLastIndex((message) => message.role === "assistant") + 1;
}

/** The user's text since the agent last answered. */
export function pendingInput(messages: Messages): string {
  return userTexts(messages.slice(afterLastAnswer(messages))).join("\n\n");
}

/** Earlier conversation, for an engine that joins mid-conversation (a switched session). */
export function transcript(messages: Messages): string {
  const lines = messages.slice(0, afterLastAnswer(messages)).flatMap((message) => {
    if (message.role !== "user" && message.role !== "assistant") return [];
    const text = textOf(message.content);
    return text === "" ? [] : [`${message.role === "user" ? "User" : "Assistant"}: ${text}`];
  });
  return lines.join("\n\n");
}

/** A native session that was told nothing but its instructions. */
export const newcomer = (instructions: string): Known => ({ users: 0, digest: digestOf([]), instructions: digestOf(instructions) });

/** What a native session knows once it was sent this step. */
export function knownAfter(messages: Messages, instructions: string): Known {
  const users = userTexts(messages);
  return { users: users.length, digest: digestOf(users), instructions: digestOf(instructions) };
}

/** The user messages the session lacks. A conversation that is no longer the one it was told (compacted, rewound) counts from the last answer. */
function unsent(messages: Messages, known: Known | undefined): string {
  if (known === undefined) return pendingInput(messages);
  const users = userTexts(messages);
  return digestOf(users.slice(0, known.users)) === known.digest ? users.slice(known.users).join("\n\n") : pendingInput(messages);
}

/** The message of this step, for a session that knows `known` (undefined: a binding of an older Tack, which did not say). */
export function stepMessage(messages: Messages, instructions: string, known: Known | undefined): string {
  if (known?.users === 0) {
    const earlier = transcript(messages);
    const input = pendingInput(messages) || "Continue.";
    return earlier === "" ? input : `Conversation so far (you are joining it now):\n\n${earlier}\n\n---\n\n${input}`;
  }
  const input = unsent(messages, known) || "Continue.";
  if (known === undefined || known.instructions === digestOf(instructions)) return input;
  return `Your instructions have changed. These replace all the ones you were given before:\n\n<instructions>\n${instructions}\n</instructions>\n\n---\n\n${input}`;
}
