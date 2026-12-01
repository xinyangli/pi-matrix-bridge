/**
 * Host commands, triggered by a leading "!".
 *
 * This is a fixed table of session actions the omp extension API exposes, not a
 * generic passthrough. omp 18.13 gives an extension no way to run a built-in
 * slash command (`sendUserMessage` pins `expandPromptTemplates: false`, and the
 * built-in registry is only reachable from the TUI/RPC input layer), so there
 * is nothing to forward. Unknown "!text" stays ordinary chat text, exactly like
 * "/text".
 *
 * The bridge's own admin commands also use "!", and they win: challenge-auth
 * consumes them before this module sees the message.
 */

/** One parsed host invocation: `!name args`. */
export interface ParsedHostCommand {
  name: string;
  args: string;
}

/** The model shape a session command needs; matches the host model object. */
export interface HostModel {
  provider: string;
  id: string;
}

/**
 * Host actions this bridge can really invoke from an extension.
 *
 * Each maps one-to-one onto an omp extension API call, so a command handled
 * here has the same effect as the same command typed in the host TUI.
 */
export interface HostCommandApi {
  /** `ctx.compact()`, which rejects when the session cannot be compacted. */
  compact(instructions?: string): Promise<void> | void;
  /** `ctx.models.resolve()`: provider/id, bare id, or a configured role. */
  resolveModel(spec: string): HostModel | undefined;
  /** `ctx.model`: the live session model. */
  getModel(): HostModel | undefined;
  /** `pi.setModel()`: resolves false when the model has no usable credentials. */
  setModel(model: HostModel): Promise<boolean>;
  /** `pi.getThinkingLevel()`. */
  getThinkingLevel(): string;
  /** `pi.setThinkingLevel()`, which clamps to what the live model supports. */
  setThinkingLevel(level: string): void;
}

/** Commands with a real Extension API action behind them. */
export const SUPPORTED_COMMANDS = ["compact", "model", "thinking"] as const;

/**
 * Parse a leading-"!" invocation.
 *
 * The name ends at the first whitespace or colon, mirroring how the host
 * parses built-ins (`!model:opus` is the model command with `opus`). The
 * remainder keeps its inner spacing so `!compact a  b` passes "a  b" through
 * as the compaction focus.
 */
export function parseHostCommand(text: string): ParsedHostCommand | null {
  const trimmed = String(text ?? "").trim();
  if (!trimmed.startsWith("!")) return null;
  const body = trimmed.slice(1);
  const separator = body.search(/[\s:]/);
  const name = (separator === -1 ? body : body.slice(0, separator)).trim().toLowerCase();
  // A bare "!" is punctuation, not a command.
  if (name.length === 0) return null;
  const args = separator === -1 ? "" : body.slice(separator + 1).trim();
  return { name, args };
}

/** True when the message starts with a known `!command`. */
export function isHostCommand(text: string): boolean {
  const command = parseHostCommand(text);
  return command !== null && (SUPPORTED_COMMANDS as readonly string[]).includes(command.name);
}

/**
 * Run one parsed command against the host, translating failures into reply
 * text instead of throwing. A rejected host call must never look like a
 * delivered command. Returns null when the name has no host action.
 */
export async function runHostCommand(
  command: ParsedHostCommand,
  host: HostCommandApi,
): Promise<string | null> {
  switch (command.name) {
    case "compact": {
      await host.compact(command.args.length > 0 ? command.args : undefined);
      return "✅ Context compacted.";
    }

    case "model": {
      if (command.args.length === 0) {
        const current = host.getModel();
        const label = current ? `${current.provider}/${current.id}` : "none";
        return `🤖 Current model: ${label}\n` + "Usage: !model <provider/model or configured role>";
      }
      const model = host.resolveModel(command.args);
      if (!model) {
        return `❌ No model matches "${command.args}".`;
      }
      if (!(await host.setModel(model))) {
        return `❌ ${model.provider}/${model.id} has no usable credentials in this session.`;
      }
      return `🤖 Model set to ${model.provider}/${model.id}.`;
    }

    case "thinking": {
      if (command.args.length === 0) {
        return `💡 Thinking level: ${host.getThinkingLevel()}\nUsage: !thinking <level>`;
      }
      host.setThinkingLevel(command.args);
      // Read back after the fact: the host clamps the level to the live model.
      return `💡 Thinking level set to ${host.getThinkingLevel()}.`;
    }

    default:
      return null;
  }
}

/**
 * Handle a Matrix message that may be a known host command.
 *
 * Returns false for anything without a host action, so the caller forwards the
 * text like any other message. Returns true once a reply has been sent, whether
 * the command succeeded or not: the caller must not also forward it.
 */
export async function handleHostCommand(
  text: string,
  host: HostCommandApi,
  reply: (message: string) => unknown,
): Promise<boolean> {
  const command = parseHostCommand(text);
  if (!command) return false;

  let message: string | null;
  try {
    message = await runHostCommand(command, host);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    message = `❌ !${command.name} failed: ${reason}`;
  }
  if (message === null) return false;

  try {
    await reply(message);
  } catch {
    // The room may have been left or the transport dropped mid-reply. There is
    // no other surface to report to, and the command itself already ran.
  }
  return true;
}
