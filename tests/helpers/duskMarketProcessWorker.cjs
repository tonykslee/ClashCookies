const { assertDisposableDatabaseUrl } = require("./disposableDatabase");

const databaseUrl = process.env.DATABASE_URL;
const testDatabaseUrl = process.env.DUSK_MARKET_PG_TEST_URL;
if (!databaseUrl || !testDatabaseUrl || databaseUrl !== testDatabaseUrl) {
  throw new Error("DATABASE_URL must exactly match DUSK_MARKET_PG_TEST_URL");
}
assertDisposableDatabaseUrl(testDatabaseUrl, "dusk_market_test");

const { Duskit } = require("../../src/commands/Dusk");
const { DuskAdmin } = require("../../src/commands/DuskAdmin");
const { duskMarketEligibilityProvider } = require("../../src/services/DuskMarketEligibilityService");
const { prisma } = require("../../src/prisma");
const { PermissionFlagsBits, PermissionsBitField, REST } = require("discord.js");

const GUILD = "900000000000000001";
const MEMBER = "200000000000000001";
const ADMIN = "200000000000000009";
const ROLE = "300000000000000001";

function fakeGuild(hasRole) {
  return {
    id: GUILD,
    client: { token: "synthetic-token" },
    roles: {
      fetch: async (id) => ({ id, managed: false, permissions: new PermissionsBitField(0n) }),
    },
    members: {
      fetchMe: async () => ({
        permissions: new PermissionsBitField(PermissionFlagsBits.ManageRoles),
        roles: { highest: { comparePositionTo: () => 1 } },
      }),
      fetch: async ({ user }) => ({
        id: user,
        displayName: "Synthetic member",
        roles: { cache: new Set(hasRole && user === MEMBER ? [ROLE] : []) },
      }),
    },
  };
}

function collector() {
  let onCollect;
  return {
    message: { createMessageComponentCollector: () => ({ on: (event, listener) => { if (event === "collect") onCollect = listener; }, stop: () => undefined }) },
    press: async (component) => onCollect(component),
  };
}

async function purchaseWithUncertainGrant() {
  REST.prototype.put = async () => { throw new Error("synthetic transport lost after request"); };
  duskMarketEligibilityProvider.evaluate = async () => ({ status: "eligible" });
  const id = "market-process-one";
  const ui = collector();
  await Duskit.run({}, {
    id,
    commandName: "duskit",
    guildId: GUILD,
    user: { id: MEMBER },
    reply: async () => undefined,
    deferReply: async () => undefined,
    editReply: async () => undefined,
    fetchReply: async () => ui.message,
  }, {});

  async function press(action) {
    const button = {
      customId: `dusk:${id}:${action}`,
      user: { id: MEMBER },
      guildId: GUILD,
      guild: fakeGuild(false),
      update: async () => undefined,
      reply: async () => undefined,
      deferUpdate: async () => undefined,
      editReply: async () => undefined,
    };
    await ui.press(button);
  }

  await press("market");
  await press("buy");
  await press("confirm");
  process.stdout.write("PURCHASE_PROCESS_EXITED_PENDING\n");
}

async function reconcileAfterRestart() {
  const id = "admin-process-two";
  const ui = collector();
  const guild = fakeGuild(true);
  const interaction = {
    id,
    user: { id: ADMIN },
    guildId: GUILD,
    guild,
    member: {},
    memberPermissions: { has: (permission) => permission === PermissionFlagsBits.Administrator },
    inGuild: () => true,
    options: {
      getSubcommand: () => "reconcile",
      getUser: () => ({ id: MEMBER, username: "Synthetic member" }),
      getString: () => "synthetic process-restart recovery",
    },
    reply: async () => undefined,
    deferReply: async () => undefined,
    editReply: async (payload) => { interaction.preview = payload; },
    fetchReply: async () => ui.message,
  };

  await DuskAdmin.run({}, interaction, {});
  const button = {
    customId: `dusk-admin:entitlement:${id}:confirm`,
    user: { id: ADMIN },
    guildId: GUILD,
    guild,
    member: {},
    memberPermissions: { has: (permission) => permission === PermissionFlagsBits.Administrator },
    inGuild: () => true,
    reply: async () => undefined,
    update: async () => undefined,
    deferUpdate: async () => undefined,
    editReply: async (payload) => { button.result = payload; },
  };
  await ui.press(button);
  if (!String(button.result?.content).includes("purchase is now charged and active")) {
    throw new Error("Fresh-process reconcile did not settle the verified role");
  }
  process.stdout.write("RECOVERY_PROCESS_CONFIRMED_ROLE_AND_SETTLED\n");
}

(async () => {
  if (process.argv[2] === "purchase") await purchaseWithUncertainGrant();
  else if (process.argv[2] === "reconcile") await reconcileAfterRestart();
  else throw new Error("Unknown worker phase");
})()
  .catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
