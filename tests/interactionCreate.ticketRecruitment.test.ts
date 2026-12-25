import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => {
  vi.doUnmock("../src/commands/TicketRecruitment");
  vi.resetModules();
  vi.restoreAllMocks();
});

describe("interactionCreate recruitment routing", () => {
  it("routes applicant buttons and staff review selectors through the live component listener", async () => {
    const applicantButton = vi.fn(async () => undefined);
    const staffSelector = vi.fn(async () => undefined);
    const noOp = vi.fn(async () => undefined);
    const isRecruitment = (customId: string) => customId.startsWith("ticket:rec:");
    vi.doMock("../src/commands/TicketRecruitment", () => ({
      handleRecruitmentButton: applicantButton,
      handleRecruitmentModal: noOp,
      handleRecruitmentSelect: staffSelector,
      isTicketRecruitmentCustomId: isRecruitment,
    }));
    const { default: register } = await import("../src/listeners/interactionCreate");
    let handler: ((interaction: any) => Promise<void>) | undefined;
    register({ on: (_event: string, callback: (interaction: any) => Promise<void>) => { handler = callback; } } as any, {} as any);
    if (!handler) throw new Error("interactionCreate listener was not registered");

    const button = {
      customId: "ticket:rec:done:ticket-1",
      isAutocomplete: () => false,
      isButton: () => true,
      isStringSelectMenu: () => false,
      isUserSelectMenu: () => false,
      isModalSubmit: () => false,
      isChatInputCommand: () => false,
    };
    await handler(button);
    expect(applicantButton).toHaveBeenCalledWith(button, expect.anything());

    const review = {
      customId: "ticket:rec:rv:ticket-1",
      isAutocomplete: () => false,
      isButton: () => false,
      isStringSelectMenu: () => true,
      isUserSelectMenu: () => false,
      isModalSubmit: () => false,
      isChatInputCommand: () => false,
    };
    await handler(review);
    expect(staffSelector).toHaveBeenCalledWith(review);
  }, 120000);
});
