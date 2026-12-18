/**
 * `codetour acp serve`: the ACP agent a Host launches.
 *
 * The Host starts this command with the CLI's absolute path and speaks to it on
 * the standard channel — NDJSON on stdin and stdout, one JSON-RPC message per
 * line. Standard output is the wire: every diagnostic goes to standard error,
 * because one stray line closes the Host's connection.
 *
 * The command ends when the Host closes the channel and not before: a session
 * outlives every Step change, so there is no moment of its own at which the
 * agent could stop. The conversation the questions are answered by is composed
 * here — the Agent Catalogue's rules, the Agent Controller and the shared Step
 * Conversations engine — and it is released with the channel, so no agent
 * process outlives the reader who started it.
 */
import { Readable, Writable } from "stream";
import * as acp from "@agentclientprotocol/sdk";
import { createCodeTourAcpAgent } from "./agent";
import { createAcpStepConversation } from "./conversation";

/** Serves the ACP agent on stdin/stdout until the Host closes the channel. */
export async function runAcpServe(): Promise<number> {
  const conversation = createAcpStepConversation();
  const connection = createCodeTourAcpAgent({ conversation }).connect(
    acp.ndJsonStream(
      Writable.toWeb(process.stdout) as unknown as WritableStream<Uint8Array>,
      Readable.toWeb(process.stdin) as unknown as ReadableStream<Uint8Array>
    )
  );
  try {
    await connection.closed;
  } finally {
    // The channel is closed, so the reader has nothing left to answer: release
    // standard input, and every agent the conversation started, instead of
    // keeping the process alive on either.
    process.stdin.destroy();
    await conversation.dispose();
  }
  return 0;
}
