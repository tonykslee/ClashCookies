import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** A command that answers with its own error message is stored as a failed use, through the real listener. */
type Listener = (interaction: unknown) => Promise<void>;
const ME = "111111111111111111";

async function setUp() {
  vi.stubEnv("GUILD_ID", "123456789012345678");
  vi.stubEnv("DUSK_PERSONAL_POTION_CALC_ENABLED", "true");
  const { TelemetryIngestService } = await import("../src/services/telemetry/ingest");
  const recorded = vi.spyOn(TelemetryIngestService.getInstance(), "recordCommandLifecycle").mockImplementation(() => undefined);
  const calculator = await import("../src/services/PotionCalculatorService");
  const { default: register } = await import("../src/listeners/interactionCreate");
  const handlers = new Map<string, Listener>();
  register({ on: vi.fn((event: string, handler: Listener) => handlers.set(event, handler)) } as never, {} as never);
  return { handler: handlers.get("interactionCreate")!, recorded, calculator };
}

function potion(timeLeft = "1d") {
  const values: Record<string, string> = { type: "builder", "time-left": timeLeft };
  const reply = vi.fn().mockResolvedValue(undefined);
  return {
    sent: reply,
    interaction: {
      id: "1", commandName: "potion", guildId: null, authorizingIntegrationOwners: { "1": ME }, user: { id: ME },
      inGuild: () => false, isAutocomplete: () => false, isButton: () => false, isUserSelectMenu: () => false,
      isStringSelectMenu: () => false, isModalSubmit: () => false, isChatInputCommand: () => true,
      options: {
        data: [], getSubcommand: () => null, getSubcommandGroup: () => null,
        getString: (option: string) => values[option] ?? null, getInteger: (option: string) => (option === "num-pots" ? 2 : null),
      },
      deferReply: vi.fn(), reply, editReply: vi.fn(), followUp: vi.fn(),
    },
  };
}
/** What was stored once each run ended; "start" is not a stored use. */
const outcomes = (recorded: { mock: { calls: unknown[][] } }) =>
  recorded.mock.calls.map(([event]) => (event as { status: string }).status).filter((status) => status !== "start");

beforeEach(() => { vi.restoreAllMocks(); vi.resetModules(); });
afterEach(() => vi.unstubAllEnvs());

describe("a command that answers with its own error message", () => {
  it("is stored as one failed use, with the same reply", async () => {
    const { handler, recorded, calculator } = await setUp();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(calculator, "calculatePotionCompletion").mockImplementationOnce(() => { throw new Error("broken"); });
    const failed = potion();
    await handler(failed.interaction);
    expect(failed.sent).toHaveBeenCalledTimes(1);
    expect(failed.sent.mock.calls[0][0]).toMatchObject({
      ephemeral: true, content: "Failed to calculate potion timing. Check the inputs and try again.",
    });
    expect(outcomes(recorded)).toEqual(["failure"]);

    // The next run is judged on its own.
    await handler(potion().interaction);
    expect(outcomes(recorded)).toEqual(["failure", "success"]);
  });

  it("does not make invalid input a failure", async () => {
    const { handler, recorded } = await setUp();
    const invalid = potion("soon");
    await handler(invalid.interaction);
    expect(invalid.sent.mock.calls[0][0].content).toBeTruthy();
    expect(outcomes(recorded)).toEqual(["success"]);
  });
}, 60_000); // The first case pays for loading the whole listener.
