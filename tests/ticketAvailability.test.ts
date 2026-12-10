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
      return {
        disabled: payload.components[0]!.toJSON().components[0]!.disabled,
        footer: payload.embeds[0]!.toJSON().footer?.text,
      };
    };

    expect(render({ POLLING_ENV: "prod" })).toEqual({ disabled: true, footer: TICKET_OPENING_UNAVAILABLE_TEXT });
    expect(render({ POLLING_ENV: "prod", [FLAG]: "true" })).toEqual({ disabled: false, footer: "Pilot testing only." });
  });
});
