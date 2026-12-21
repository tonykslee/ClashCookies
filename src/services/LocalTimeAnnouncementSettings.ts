import { SettingsService } from "./SettingsService";

export const DEFAULT_LOCAL_TIME_TEMPLATE = "Scheduled for {time}.";
export const LOCAL_TIME_TEMPLATE_LIMIT = 1900;

export function isLocalTimeTemplate(template: string): boolean {
  return template.length <= LOCAL_TIME_TEMPLATE_LIMIT &&
    (template.match(/\{time\}/g) ?? []).length === 1 &&
    !/@(?:everyone|here)\b|<[@#]/i.test(template);
}

export class LocalTimeAnnouncementSettings {
  constructor(private readonly settings = new SettingsService()) {}

  private key(guildId: string): string {
    return `local_time_announcement_template_v1:${guildId}`;
  }

  async get(guildId: string): Promise<string> {
    const stored = await this.settings.get(this.key(guildId));
    if (stored === null) return DEFAULT_LOCAL_TIME_TEMPLATE;
    if (!isLocalTimeTemplate(stored)) throw new Error("Invalid saved local-time announcement template");
    return stored;
  }

  async set(guildId: string, template: string): Promise<void> {
    if (!isLocalTimeTemplate(template)) throw new Error("Invalid local-time announcement template");
    await this.settings.set(this.key(guildId), template);
  }

  async reset(guildId: string): Promise<void> {
    await this.settings.delete(this.key(guildId));
  }
}
