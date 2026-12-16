import { describe, expect, it } from "vitest";
import { buildTicketPanelPayload, TICKET_OPENING_UNAVAILABLE_TEXT } from "../src/services/tickets/TicketPanelService";
import { isTicketOpeningEnabled } from "../src/services/tickets/ticketAvailability";

const FLAG = "NATIVE_TICKETS_PRODUCTION_ENABLED";
const env = (values: Record<string, string>) => values as NodeJS.ProcessEnv;

describe("ticket availability", () => {
  it.each([undefined, "", "false", "1", "yes", "enabled"])("stays off in production when the flag is %j", (value) => {
    expect(isTicketOpeningEnabled(env({ POLLING_ENV: "prod", ...(value === undefined ? {} : { [FLAG]: value }) }))).toBe(
      false,
    );
  });

  it.each(["true", "TRUE", " true "])("turns on in active production when the flag is %j", (value) => {
    expect(isTicketOpeningEnabled(env({ POLLING_ENV: "prod", [FLAG]: value }))).toBe(true);
    expect(isTicketOpeningEnabled(env({ POLLING_ENV: "prod", POLLING_MODE: "active", [FLAG]: value }))).toBe(true);
  });

  it.each([
    ["a production mirror", { POLLING_ENV: "prod", POLLING_MODE: "mirror" }],
    ["staging", { POLLING_ENV: "staging" }],
    ["a staging mirror", { POLLING_ENV: "staging", POLLING_MODE: "mirror" }],
    ["an unrecognized environment", { POLLING_ENV: "somewhere" }],
    ["no environment", {}],
    ["a development mirror", { POLLING_ENV: "dev", POLLING_MODE: "mirror" }],
  ])("stays off in %s even with the flag", (_label, values) => {
    expect(isTicketOpeningEnabled(env({ ...values, [FLAG]: "true" }))).toBe(false);
  });

  it("needs no flag in active local development", () => {
    expect(isTicketOpeningEnabled(env({ POLLING_ENV: "dev" }))).toBe(true);
  });

  it("enables a published panel's menu only with the flag", () => {
    const panel = { id: "panel-1", title: "Pilot", description: "Open a ticket", imageUrl: null };
    const types = [{ id: "type-1", label: "Pilot", description: null, emoji: null }];
    const render = (values: Record<string, string>) => {
      const payload = buildTicketPanelPayload(panel, types, env(values));
      const selector = payload.components[0]!.toJSON().components[0]!;
      return {
        footer: payload.embeds[0]!.toJSON().footer?.text,
        selector,
      };
    };

    expect(render({ POLLING_ENV: "prod" })).toEqual({
      footer: TICKET_OPENING_UNAVAILABLE_TEXT,
      selector: expect.objectContaining({
        custom_id: "ticket:open:panel-1",
        disabled: true,
        placeholder: TICKET_OPENING_UNAVAILABLE_TEXT,
        options: [expect.objectContaining({ value: "type-1" })],
      }),
    });
    expect(render({ POLLING_ENV: "prod", [FLAG]: "true" })).toEqual({
      footer: undefined,
      selector: expect.objectContaining({
        custom_id: "ticket:open:panel-1",
        disabled: false,
        placeholder: "Choose a ticket type",
        options: [expect.objectContaining({ value: "type-1" })],
      }),
    });
  });
});
