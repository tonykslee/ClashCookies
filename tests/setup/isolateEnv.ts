/**
 * Runs before every test file. Loading @prisma/client applies .env to variables that are still unset,
 * so a developer's GUILD_ID would otherwise decide which server's settings keys the tests read. CI has
 * none; an explicitly exported value or a test's own stub still wins.
 */
process.env.GUILD_ID ??= "";
